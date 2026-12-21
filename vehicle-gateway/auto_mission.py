"""Explicit ArduCopter mission start and recovery commands. Never retries actions."""
import time


class AutoMissionControl:
    def __init__(self, fcu):
        self.fcu = fcu

    def device(self, code):
        from flight_controller import FcuError
        d = self.fcu._device(code)
        if not self.fcu.g.can_write(d,'missionExecutionEnabled') or d['config']['type'] != 'UAV' or d['values'].get('autopilot') != 3 or d['values'].get('vehicleType') not in (2,3,4,13,14,15):
            raise FcuError(403, '该设备未开放 ArduCopter AUTO 航线执行')
        return d

    def preflight(self, code, items):
        from flight_controller import FcuError
        with self.fcu.cv:
            self.device(code)
            self.fcu._arm_preconditions(code)
            if items[-1]['command'] != 20:
                raise FcuError(400, '真实 AUTO 航线须以返航结束，请勾选完成后返航')
            if any(row['command'] in (16,22) and row['z'] <= 0 for row in items):
                raise FcuError(400, '真实 AUTO 起飞点和航点高度必须大于零')
            target = self.target(code)
            started = time.monotonic()
            self.fcu._send(code, self.fcu.g.sender.command_long_encode(*target,512,0,245,0,0,0,0,0,0))
            while time.monotonic()-started < 4:
                self.device(code)
                landed = self.fcu.cache[code].get('landed', {})
                if landed.get('at',0) >= started:
                    if landed['state'] != 1:
                        raise FcuError(409, '飞控未确认在地面；此入口仅用于从地面启动新航线')
                    return
                self.fcu.cv.wait(.1)
            raise FcuError(504, '未收到新鲜的飞控着陆状态；未解锁、未启动')

    def target(self, code):
        c = self.fcu.g.devices[code]['config']
        return c['systemId'], c.get('componentId',1)

    def reset_start(self, id, code):
        from flight_controller import FcuError
        with self.fcu.cv:
            self.fcu._device(code,write=True)
            started=time.monotonic()
            self.fcu.cache[code].setdefault('commandAcks',{}).pop(224,None)
            self.fcu.cache[code].pop('missionProgress',None)
            self.fcu._stage(id,'MISSION_BEGIN',detail='回读一致，设置新航线从第一项起飞指令开始；尚未解锁')
            self.fcu._send(code,self.fcu.g.sender.command_long_encode(*self.target(code),224,0,1,0,0,0,0,0,0))
            while time.monotonic()-started<5:
                ack=self.fcu.cache[code].get('commandAcks',{}).get(224,{})
                progress=self.fcu.cache[code].get('missionProgress',{})
                if ack.get('command')==224 and ack.get('at',0)>=started:
                    if ack['result'] not in (0,5):raise FcuError(409,'飞控拒绝设置航线起点；未解锁')
                    if ack['result']==0 and progress.get('currentSeq')==1 and progress.get('receivedAtMs',0)>=int(time.time()*1000)-5000:return
                self.fcu.cv.wait(.1)
            raise FcuError(504,'航线起点未确认；未解锁、未启动')

    def command(self, id, code, command, mode, field, detail):
        from flight_controller import FcuError
        with self.fcu.cv:
            d = self.device(code)
            if not d['values'].get('armed'):
                raise FcuError(409, '飞控未确认解锁；未发送飞行指令')
            started = time.monotonic()
            heartbeat_at = self.fcu.g.clock()
            self.fcu.cache[code].setdefault('commandAcks',{}).pop(command,None)
            self.fcu._stage(id, 'AUTO_START' if command==300 else 'FLIGHT_ACTION', **{field+'Sent':True}, detail=detail)
            # Write-ahead journal precedes the single physical command.
            self.fcu._send(code, self.fcu.g.sender.command_long_encode(*self.target(code),command,0,0,0,0,0,0,0,0))
            while time.monotonic()-started < 8:
                if command==300 and self.fcu.jobs[id].get('interruptedByRecovery'):raise FcuError(409,'接管指令已请求，AUTO 启动流程已中止；请核对实时模式')
                self.device(code)
                ack = self.fcu.cache[code].get('commandAcks',{}).get(command,{})
                if ack.get('command')==command and ack.get('at',0)>=started:
                    if ack['result'] not in (0,5):
                        self.fcu._stage(id,'STOPPED',**{field+'Rejected':True})
                        raise FcuError(409,'飞控拒绝指令，MAV_RESULT='+str(ack['result'])+'；请核对实时模式和解锁状态')
                    if ack['result']==0 and d['seen'].get('HEARTBEAT',-1)>=heartbeat_at and d['values'].get('customMode')==mode and d['values'].get('armed'):
                        return
                self.fcu.cv.wait(.1)
            raise FcuError(504,'指令执行结果未确认；不会自动重发，请核对实时状态并按需接管')

    def launch(self, id, code):
        from flight_controller import FcuError
        with self.fcu.cv:
            d = self.device(code)
            if self.fcu.jobs[id].get('interruptedByRecovery'):raise FcuError(409,'接管指令已请求，未发送 AUTO 启动')
            s = next(row for row in self.fcu.g.snapshot()['devices'] if row['deviceCode']==code)
            if not s['positionValid'] or s.get('gpsFix')!=6 or d['values'].get('customMode') not in (0,2,4,5,16):
                raise FcuError(409,'启动前定位或模式发生变化；不会发送 AUTO 指令，请核对解锁状态')
            # Read-only stream requests: continuous progress is independent of start ACK.
            for msgid in (42,245):
                self.fcu._send(code,self.fcu.g.sender.command_long_encode(*self.target(code),511,0,msgid,1000000,0,0,0,0,0))
        self.command(id,code,300,3,'missionStart','请求进入真实 AUTO 并启动航线；等待回执和模式确认')
        return {'verified':True,'armed':True,'missionStarted':True,
            'detail':'飞控已接受任务启动并确认 AUTO；这表示启动成功，航线完成及着陆须以实时遥测为准'}

    def recovery(self, id, code, action):
        command,mode,label = {'HOLD':(17,5,'悬停'),'RTL':(20,6,'返航'),'LAND':(21,9,'降落')}[action]
        self.command(id,code,command,mode,'flightAction','请求'+label+'，等待飞控回执和模式确认')
        return {'action':action,'detail':'飞控已确认'+label+'模式；动作完成及着陆须以实时遥测为准'}
