"""Real FCU transactions. Physical actions require explicit confirmation; no force or retry."""
import copy
import hashlib
import json
import math
from pathlib import Path
import struct
import threading
import time
import uuid
from collections import deque
from pymavlink.dialects.v20 import ardupilotmega as mav
from mission_read import MissionRead, MissionReadError, MISSION_TYPES, READ_RESPONSES
from auto_mission import AutoMissionControl

class FcuError(Exception):
    def __init__(self, status, detail):
        super().__init__(detail)
        self.status=status

def safe_number(value):
    return value if isinstance(value,(int,float)) and math.isfinite(value) else None

def same_item(a,b):
    frames={5:0,6:3,11:10}
    if a['command']!=b['command']:return False
    # ArduCopter 4.7 AP_Mission serializes non-positional speed/RTL items
    # with the default GLOBAL frame, even when uploaded as MAV_FRAME_MISSION.
    nonpositional=a['command'] in (20,178) and all(a.get(k)==0 and b.get(k)==0 for k in ('x','y','z'))
    if frames.get(a['frame'],a['frame'])!=frames.get(b['frame'],b['frame']):
        if not (nonpositional and a['frame'] in (0,2,5) and b['frame'] in (0,2,5)):return False
    for field in ('x','y','z','param1','param2','param3','param4'):
        av,bv=a.get(field),b.get(field)
        # The uploaded NaN yaw is not stored by ArduCopter NAV_WAYPOINT /
        # NAV_TAKEOFF; AP_Mission returns the initialized zero on download.
        if field=='param4' and a['command'] in (16,22) and av is None and bv==0:continue
        if av is None and bv is None:continue
        if av is None or bv is None or abs(av-bv)>(1 if field in ('x','y') else .01):return False
    return True

class UploadReplies:
    def __init__(self, condition, identity, sender):
        self.condition,self.identity,self.sender=condition,identity,sender
        self.queue=deque(maxlen=512)
    def offer(self,message,peer=None):
        if (message.get_srcSystem(),message.get_srcComponent())!=self.identity:return
        if message.get_type() not in ('MISSION_REQUEST','MISSION_REQUEST_INT','MISSION_ACK'):return
        if (message.target_system,message.target_component)!=(self.sender.srcSystem,self.sender.srcComponent):return
        if getattr(message,'mission_type',0)!=0:return
        self.queue.append(message);self.condition.notify_all()
    def wait(self,timeout):
        deadline=time.monotonic()+timeout
        while not self.queue:
            left=deadline-time.monotonic()
            if left<=0:return None
            self.condition.wait(left)
        return self.queue.popleft()

class FlightController:
    def __init__(self,gateway):
        self.g=gateway
        self.cv=threading.Condition(gateway.lock)
        self.transfers={}
        self.busy={code:threading.RLock() for code in gateway.devices}
        self.cache={code:{'parameters':{},'parameterCount':None,'firmware':None,'home':None,'system':{},'messages':deque(maxlen=40),'lastRead':None} for code in gateway.devices}
        self.jobs={}
        self.auto=AutoMissionControl(self)
        self.directory=Path(gateway.config.get('fcuStateDir',str(Path(__file__).resolve().parent.parent/'.local-tools'/'fcu')))
        self.journal=self.directory/'operations.json'
        if self.journal.exists():
            try:
                self.jobs=json.loads(self.journal.read_text(encoding='utf8'))
                interrupted=False
                for job in self.jobs.values():
                    if job['status']=='RUNNING':
                        job.update(status='UNKNOWN',detail='适配器重启，操作结果待核对；不会自动重发。')
                        interrupted=True
                if interrupted:self._persist()
            except (OSError,ValueError):raise RuntimeError('FCU operation journal unreadable; do not retry writes')
        for code in self.cache:
            paths=sorted(self.directory.glob(code+'-read-*.json'),key=lambda p:p.stat().st_mtime,reverse=True)
            if paths:
                try:
                    saved=json.loads(paths[0].read_text(encoding='utf8'));c=self.cache[code]
                    if saved.get('deviceCode')==code:
                        for key in ('firmware','home','system','parameterCount'):c[key]=saved.get(key,c[key])
                        c['parameters']={p['index']:p for p in saved.get('parameters',[])[:8192]}
                        c['lastRead']={'path':str(paths[0]),'readAtMs':saved.get('readAtMs'),'missions':saved.get('missions',{})}
                except (OSError,ValueError,KeyError,TypeError):pass
    def _persist(self):
        self.directory.mkdir(parents=True,exist_ok=True)
        temp=self.journal.with_suffix('.tmp')
        temp.write_text(json.dumps(self.jobs,ensure_ascii=False,allow_nan=False),encoding='utf8')
        temp.replace(self.journal)
    def _device(self,code,write=False):
        d=self.g.devices.get(code)
        if not d:raise FcuError(400,'未知设备编号')
        if not self.g.sock or d['heartbeat'] is None or self.g.clock()-d['heartbeat']>5:raise FcuError(409,'飞控心跳已过期')
        if self.g.active_mission_read is not None:raise FcuError(409,'已有计划读取操作')
        if not self.g._mission_peer_available(d,self.g.clock()):raise FcuError(409,'需要已配置端点的新鲜 MAVLink 2 心跳')
        if not self.g._mission_read_opted_in(d):raise FcuError(403,'设备未开放飞控读取')
        if write and (not self.g.can_write(d,'missionUploadEnabled') or d['values'].get('armed')):raise FcuError(409,'写入未开放，或飞控已经解锁')
        return d
    def _send(self,code,packet):
        with self.cv:
            d=self._device(code)
            data=packet.pack(self.g.sender);self.g.sender.seq=(self.g.sender.seq+1)%256
            self.g.sock.sendto(data,(d['config']['peerHost'],d['config']['peerPort']))
    def offer(self,code,message):
        c=self.cache[code];kind=message.get_type()
        if kind in READ_RESPONSES or kind in ('MISSION_REQUEST','MISSION_REQUEST_INT'):
            transfer=self.transfers.get(code)
            if transfer:
                conf=self.g.devices[code]['config']
                transfer.offer(message,(conf['peerHost'],conf['peerPort']))
        if kind=='PARAM_VALUE':
            count,index=int(message.param_count),int(message.param_index)
            if 0<count<=8192 and 0<=index<count:
                if c['parameterCount'] is not None and c['parameterCount']!=count:c['parameters']={}
                name=message.param_id
                if isinstance(name,bytes):name=name.decode('ascii',errors='replace')
                value=message.param_value
                if self.g.devices[code]['values'].get('autopilot')==12 and message.param_type in (1,2,3,4,5,6):
                    formats={1:'B',2:'b',3:'H',4:'h',5:'I',6:'i'};fmt='<'+formats[message.param_type]
                    value=struct.unpack(fmt,struct.pack('<f',value)[:struct.calcsize(fmt)])[0]
                c['parameterCount']=count
                c['parameters'][index]={'index':index,'name':name.rstrip('\0'),'value':safe_number(value),'type':int(message.param_type)}
        elif kind=='AUTOPILOT_VERSION':
            ver=message.flight_sw_version
            c['firmware']={'flightSoftwareVersion':ver,'version':f'{ver>>24}.{(ver>>16)&255}.{(ver>>8)&255}',
                'capabilities':int(message.capabilities),'vendorId':message.vendor_id,'productId':message.product_id,
                'boardVersion':message.board_version,'uid':str(message.uid)}
        elif kind=='HOME_POSITION':
            c['home']={'latitude':message.latitude/1e7,'longitude':message.longitude/1e7,'altitudeMslM':message.altitude/1000}
        elif kind=='SYS_STATUS':
            c['system']={key:getattr(message,key) for key in ('onboard_control_sensors_present','onboard_control_sensors_enabled','onboard_control_sensors_health','load','errors_count1','errors_count2','errors_count3','errors_count4')}
        elif kind=='STATUSTEXT':
            text=message.text.decode('utf8',errors='replace') if isinstance(message.text,bytes) else message.text
            c['messages'].append({'severity':message.severity,'text':text.rstrip('\0'),'receivedAtMs':int(time.time()*1000)})
        elif kind=='COMMAND_ACK':
            if getattr(message,'target_system',0) not in (0,self.g.sender.srcSystem) or getattr(message,'target_component',0) not in (0,self.g.sender.srcComponent):return
            c['commandAck']={'command':message.command,'result':message.result,'at':time.monotonic()}
            c.setdefault('commandAcks',{})[message.command]=c['commandAck']
        elif kind=='EXTENDED_SYS_STATE':
            c['landed']={'state':message.landed_state,'at':time.monotonic()}
        elif kind in ('MISSION_CURRENT','MISSION_ITEM_REACHED'):
            progress=c.setdefault('missionProgress',{})
            if kind=='MISSION_CURRENT':
                progress.update(currentSeq=message.seq,total=getattr(message,'total',0),missionState=getattr(message,'mission_state',0),receivedAtMs=int(time.time()*1000))
            else:progress.update(lastReachedSeq=message.seq,reachedAtMs=int(time.time()*1000))
        if kind in ('HEARTBEAT','PARAM_VALUE','AUTOPILOT_VERSION','HOME_POSITION','COMMAND_ACK','EXTENDED_SYS_STATE','MISSION_CURRENT','MISSION_ITEM_REACHED'):self.cv.notify_all()
    def snapshot(self,code):
        with self.cv:
            if code not in self.cache:raise FcuError(404,'未知设备')
            c=self.cache[code];d=self.g.devices[code]
            count=c['parameterCount'];parameters=sorted(c['parameters'].values(),key=lambda row:row['index'])
            complete=count is not None and count==len(parameters) and all(i in c['parameters'] for i in range(count))
            return {'deviceCode':code,'firmware':copy.deepcopy(c['firmware']),'home':copy.deepcopy(c['home']),
                'system':copy.deepcopy(c['system']),'messages':list(c['messages']),'parameterCount':count,
                'parametersReceived':len(parameters),'parametersComplete':complete,'parameters':copy.deepcopy(parameters),
                'lastRead':c['lastRead'],'autopilot':d['values'].get('autopilot'),'vehicleType':d['values'].get('vehicleType'),
                'operation':copy.deepcopy(max((j for j in self.jobs.values() if j['deviceCode']==code),key=lambda j:j['startedAtMs'],default=None)),
                'missionUploadEnabled':self.g.can_write(d,'missionUploadEnabled'),
                'missionExecutionEnabled':self.g.can_write(d,'missionExecutionEnabled'),
                'missionProgress':copy.deepcopy(c.get('missionProgress')),
                'landedState':c.get('landed',{}).get('state') if time.monotonic()-c.get('landed',{}).get('at',0)<5 else None}
    def _read_locked(self,code,kind):
        with self.cv:
            d=self._device(code);c=d['config']
            download=MissionRead(self.cv,self.g.sender,(c['systemId'],c.get('componentId',1)),(c['peerHost'],c['peerPort']),MISSION_TYPES[kind])
            self.transfers[code]=download
            try:return {'deviceCode':code,'type':kind,'items':download.download(lambda packet:self._send(code,packet))}
            finally:self.transfers.pop(code,None)
    def read_mission(self,request):
        code,kind=request.get('deviceCode'),request.get('type')
        if kind not in MISSION_TYPES or code not in self.busy:raise FcuError(400,'设备或任务类型不正确')
        if not self.busy[code].acquire(blocking=False):raise FcuError(409,'设备正在读取或下发任务')
        try:return self._read_locked(code,kind)
        finally:self.busy[code].release()
    def operation(self,id):
        with self.cv:
            if id not in self.jobs:raise FcuError(404,'操作记录不存在')
            return copy.deepcopy(self.jobs[id])
    def _stage(self,id,stage,**fields):
        with self.cv:
            self.jobs[id].update(stage=stage,**fields);self._persist()
    def _start(self,request,kind,worker):
        code=request.get('deviceCode')
        with self.cv:
            id=request.get('clientRequestId') or str(uuid.uuid4())
            try:uuid.UUID(id)
            except (ValueError,TypeError):raise FcuError(400,'请求编号必须为 UUID')
            fingerprint=hashlib.sha256(json.dumps(request,sort_keys=True,allow_nan=False).encode()).hexdigest()
            if id in self.jobs:
                if self.jobs[id].get('fingerprint')!=fingerprint:raise FcuError(409,'请求编号已经用于另一项操作')
                return copy.deepcopy(self.jobs[id])
            self._device(code,write=kind=='UPLOAD')
            if len(self.jobs)>500:raise FcuError(409,'操作日志已满，请先归档')
            active=[j for j in self.jobs.values() if j['deviceCode']==code and j['status']=='RUNNING']
            if active and (kind!='FLIGHT_ACTION' or any(j['kind']=='FLIGHT_ACTION' for j in active)):raise FcuError(409,'设备已有正在执行的操作')
            if kind=='FLIGHT_ACTION':
                self.auto.device(code)
                if not self.g.devices[code]['values'].get('armed'):raise FcuError(409,'飞控未解锁，无需发送飞行接管指令')
                for job in active:job['interruptedByRecovery']=True
            self.jobs[id]={'operationId':id,'deviceCode':code,'kind':kind,'status':'RUNNING','stage':'QUEUED',
                'startedAtMs':int(time.time()*1000),'fingerprint':fingerprint,'detail':'等待设备响应',
                'postAction':'AUTO_MISSION' if request.get('autoMissionAfterUpload') is True else 'NORMAL_ARM' if request.get('armAfterUpload') is True else 'NONE'}
            self._persist()
        def run():
            try:
                if kind=='FLIGHT_ACTION':result=worker(id,code)
                else:
                    with self.busy[code]:result=worker(id,code)
                fields={'status':'SUCCEEDED','detail':'读取完成' if kind=='READ' else '任务已下发并校验'}
                fields.update(result or {})
                self._stage(id,'COMPLETE',**fields)
            except (FcuError,MissionReadError,OSError,ValueError) as e:
                # Once an arm packet may have left, uncertainty cannot be retried automatically.
                arm_intent=self.jobs[id].get('armSent',False) and not self.jobs[id].get('armRejected',False)
                motor_intent=self.jobs[id].get('motorTestSent',False) and not self.jobs[id].get('motorTestRejected',False)
                flight_intent=any(self.jobs[id].get(key+'Sent',False) and not self.jobs[id].get(key+'Rejected',False) for key in ('missionStart','flightAction'))
                self._stage(id,'STOPPED',status='UNKNOWN' if arm_intent or motor_intent or flight_intent else 'FAILED',detail=str(e))
            except Exception as e:self._stage(id,'STOPPED',status='UNKNOWN',detail='操作异常：'+type(e).__name__+'；未自动重发')
        threading.Thread(target=run,daemon=True).start()
        return self.operation(id)
    def start_read(self,request):
        return self._start(request,'READ',self._full_read)
    def _full_read(self,id,code):
        with self.cv:
            d=self._device(code);c=d['config'];target=(c['systemId'],c.get('componentId',1))
            self._stage(id,'FIRMWARE')
            self._send(code,self.g.sender.command_long_encode(*target,520,0,1,0,0,0,0,0,0))
            for message_id in (148,242):
                self._send(code,self.g.sender.command_long_encode(*target,512,0,message_id,0,0,0,0,0,0))
        missions={}
        for kind in MISSION_TYPES:
            self._stage(id,'READ_'+kind)
            try:missions[kind]=self._read_locked(code,kind)
            except (FcuError,MissionReadError) as error:missions[kind]={'error':str(error),'status':'UNAVAILABLE'}
        self._stage(id,'PARAMETERS',missions=missions)
        with self.cv:
            current=self.snapshot(code)
            if current['parametersComplete']:
                self.cache[code]['parameters']={};self.cache[code]['parameterCount']=None
            initial=next((i for i in range(self.cache[code]['parameterCount'] or 1) if i not in self.cache[code]['parameters']),0)
            self._send(code,self.g.sender.param_request_read_encode(*target,b'',initial))
        radio=self.g.devices[code]['config']['type']=='USV'
        deadline=time.monotonic()+(600 if radio else 240)
        requested={initial:time.monotonic()}
        while time.monotonic()<deadline:
            with self.cv:
                s=self.snapshot(code)
                if s['parametersComplete']:break
                d=self.g.devices[code]
                if d['heartbeat'] is None or self.g.clock()-d['heartbeat']>5:
                    self.cv.wait(.8)
                    continue  # A radio pause must not discard already received parameters.
                count=s['parameterCount'] or 1
                # Bounded requests protect heartbeat and RTCM bandwidth on the radio.
                now=time.monotonic()
                missing=[i for i in range(count) if i not in self.cache[code]['parameters'] and now-requested.get(i,-10)>(6 if radio else 2)][:2 if radio else 4]
                for index in missing:
                    self._send(code,self.g.sender.param_request_read_encode(*target,b'',index))
                    requested[index]=now
                self.cv.wait(.8 if radio else .4)
        for attempt in range(3):
            with self.cv:
                if self.cache[code]['firmware'] is not None and self.cache[code]['home'] is not None:break
                for msgid in (148,242):self._send(code,self.g.sender.command_long_encode(*target,512,0,msgid,0,0,0,0,0,0))
                self.cv.wait(1)
        snapshot=self.snapshot(code)
        snapshot['missions']=missions
        snapshot['readAtMs']=int(time.time()*1000)
        path=self.directory/(code+'-read-'+id+'.json')
        path.write_text(json.dumps(snapshot,ensure_ascii=False,allow_nan=False,indent=2),encoding='utf8')
        self.cache[code]['lastRead']={'path':str(path),'readAtMs':snapshot['readAtMs'],'missions':missions}
        return {'parametersComplete':snapshot['parametersComplete'],'parametersReceived':snapshot['parametersReceived'],
            'parameterCount':snapshot['parameterCount'],'readFile':str(path),'missions':missions,
            'detail':'完整参数已读取' if snapshot['parametersComplete'] else '参数未收齐，缺失项已明确标记；可重新读取'}
    @staticmethod
    def validate_items(items):
        if not isinstance(items,list) or not 2<=len(items)<=254:raise FcuError(400,'需要起飞点及航点，最多 254 项')
        allowed={16,20,22,178,195}
        result=[]
        for seq,item in enumerate(items):
            if not isinstance(item,dict) or item.get('command') not in allowed:raise FcuError(400,'存在未适配的任务指令')
            if item.get('frame') not in (0,2,3,5,6,10,11) or (item.get('frame')==2 and item.get('command') not in (20,178)):raise FcuError(400,'任务坐标帧未适配')
            row={'seq':seq,'frame':item['frame'],'command':item['command'],'current':0,'autocontinue':1}
            for field in ('x','y','z','param1','param2','param3','param4'):
                v=item.get(field)
                if v is None and field.startswith('param'):row[field]=None;continue
                if isinstance(v,bool) or not isinstance(v,(int,float)) or not math.isfinite(v):raise FcuError(400,'任务参数无效')
                row[field]=v
            if int(row['x'])!=row['x'] or int(row['y'])!=row['y'] or abs(row['x'])>900000000 or abs(row['y'])>1800000000:raise FcuError(400,'任务经纬度无效')
            if not -100<=row['z']<=120:raise FcuError(400,'本机测试任务高度限制为 -100 至 120 米')
            result.append(row)
        if result[0]['command']!=22 or not any(x['command']==16 for x in result):raise FcuError(400,'无人机任务须先起飞再到航点')
        return result
    def start_upload(self,request):
        if request.get('motorTestAfterUpload') not in (None,False):raise FcuError(400,'地面站五秒电机测试已移除，请刷新页面')
        if request.get('confirmReplace') is not True:raise FcuError(400,'需要明确确认替换飞控任务')
        items=self.validate_items(request.get('items'))
        arm=request.get('armAfterUpload') is True
        auto=request.get('autoMissionAfterUpload') is True
        if auto:
            if request.get('flightConfirmed') is not True or not request.get('clientRequestId'):raise FcuError(400,'真实 AUTO 启动需要独立的本次飞行确认和固定请求编号')
            arm=True
        if arm and request.get('safetyConfirmed') is not True:raise FcuError(400,'需要本次现场解锁或飞行确认')
        return self._start(request,'UPLOAD',lambda id,code:self._upload(id,code,items,arm,auto=auto))
    def start_flight_action(self,request):
        if not self.g.control_enabled():raise FcuError(403,'地面站实机控制未启用')
        code=request.get('deviceCode');action=request.get('action')
        if action not in ('HOLD','RTL','LAND') or request.get('flightConfirmed') is not True or not request.get('clientRequestId'):raise FcuError(400,'飞行操作需要有效动作、本次确认及固定请求编号')
        return self._start(request,'FLIGHT_ACTION',lambda id,target:self.auto.recovery(id,target,action))
    def _arm_preconditions(self,code):
        d=self._device(code,write=True);v=d['values']
        if v.get('autopilot')!=3 or d['config']['type']!='UAV' or v.get('vehicleType') not in (2,3,4,13,14,15):raise FcuError(409,'当前自动解锁仅适配 ArduCopter 无人机')
        if v.get('customMode') not in (0,2,4,5,16):raise FcuError(409,'当前模式不允许自动解锁；不会自动切换 AUTO 模式')
        s=next(x for x in self.g.snapshot()['devices'] if x['deviceCode']==code)
        if not s['positionValid'] or s.get('gpsFix')!=6:raise FcuError(409,'自动解锁需要新鲜的 RTK 固定解')
    def _upload(self,id,code,items,arm,motor=False,auto=False):
        if motor:raise FcuError(400,'地面站五秒电机测试已移除')
        with self.cv:
            d=self._device(code,write=True)
            if d['config']['type']!='UAV' or d['values'].get('autopilot')!=3:raise FcuError(409,'任务写入当前仅适配 ArduCopter 无人机')
            if arm:self._arm_preconditions(code)
        if auto:self.auto.preflight(code,items)
        self._stage(id,'BACKUP')
        previous=self._read_locked(code,'MISSION')
        backup=self.directory/(code+'-mission-before-'+id+'.json');backup.write_text(json.dumps(previous,allow_nan=False,indent=2),encoding='utf8')
        home=self.cache[code].get('home')
        if not home or (not home['latitude'] and not home['longitude']):raise FcuError(409,'尚未读到飞控 HOME_POSITION，请先完整读取飞控')
        home_item={'seq':0,'frame':0,'command':16,'current':0,'autocontinue':1,
            'x':round(home['latitude']*1e7),'y':round(home['longitude']*1e7),'z':home['altitudeMslM'],
            'param1':0,'param2':0,'param3':0,'param4':0}
        rows=[home_item]+[{**item,'seq':index+1} for index,item in enumerate(items)]
        # Let any delayed download replies drain before the write transaction.
        time.sleep(2)
        with self.cv:
            self._device(code,write=True)
            conf=d['config'];target=(conf['systemId'],conf.get('componentId',1))
            replies=UploadReplies(self.cv,target,self.g.sender);self.transfers[code]=replies
            self._stage(id,'UPLOAD',backupFile=str(backup),itemCount=len(rows),missionItemEncoding='MISSION_ITEM_INT')
            self._send(code,self.g.sender.mission_count_encode(*target,len(rows),0))
            deadline=time.monotonic()+35;sent=set();count_attempts=1;accepted=False
            try:
                while time.monotonic()<deadline:
                    msg=replies.wait(2)
                    if msg is None:
                        if not sent and count_attempts<3:
                            self._send(code,self.g.sender.mission_count_encode(*target,len(rows),0));count_attempts+=1;continue
                        raise FcuError(504,'任务下发回执超时；未解锁，须回读核对')
                    if msg.get_type()=='MISSION_ACK':
                        if msg.type!=0:raise FcuError(502,'飞控拒绝任务，MAV_MISSION_RESULT='+str(msg.type))
                        if len(sent)!=len(rows):raise FcuError(502,'任务确认早于完整传输，未解锁')
                        accepted=True;break
                    seq=msg.seq
                    if not 0<=seq<len(rows):raise FcuError(502,'飞控请求了无效任务序号')
                    r=rows[seq]
                    vals=[float('nan') if r[k] is None else r[k] for k in ('param1','param2','param3','param4')]
                    frame={0:5,3:6,10:11}.get(r['frame'],r['frame'])
                    # MAVLink requires INT items even in reply to deprecated
                    # MISSION_REQUEST. Float degrees lose sub-metre precision.
                    packet=self.g.sender.mission_item_int_encode(*target,seq,frame,r['command'],0,1,*vals,int(r['x']),int(r['y']),r['z'],0)
                    self._send(code,packet);sent.add(seq)
                if not accepted:raise FcuError(504,'未收到任务完成回执；未解锁')
            finally:self.transfers.pop(code,None)
        self._stage(id,'VERIFY')
        time.sleep(2)
        result=self._read_locked(code,'MISSION')['items']
        verification=self.directory/(code+'-mission-verify-'+id+'.json')
        verification.write_text(json.dumps({'missionItemEncoding':'MISSION_ITEM_INT','expected':rows,'actual':result},ensure_ascii=False,allow_nan=False,indent=2),encoding='utf8')
        self._stage(id,'VERIFY',verificationFile=str(verification))
        mismatch=next((a['seq'] for a,b in zip(rows[1:],result[1:]) if not same_item(a,b)),None)
        if len(result)!=len(rows) or mismatch is not None:raise FcuError(502,'飞控任务回读与下发内容不一致'+('，任务序号 '+str(mismatch) if mismatch is not None else '，任务数量不同')+'；未解锁')
        self._stage(id,'VERIFIED',verified=True)
        if auto:self.auto.reset_start(id,code)
        if not arm:return {'verified':True,'armed':False,'detail':'任务已下发并回读校验；未解锁、未启动任务'}
        with self.cv:
            self._arm_preconditions(code)
            started=time.monotonic();self.cache[code].pop('commandAck',None)
            self._stage(id,'ARM',armSent=True)
            # Normal arm only, once. Never use force-arm magic or retry this packet.
            self._send(code,self.g.sender.command_long_encode(*target,400,0,1,0,0,0,0,0,0))
            while time.monotonic()-started<8:
                if auto and self.jobs[id].get('interruptedByRecovery'):raise FcuError(409,'接管指令已请求，AUTO 启动流程已中止；请核对实时模式')
                ack=self.cache[code].get('commandAck',{})
                if ack.get('command')==400 and ack.get('at',0)>=started and ack.get('result') not in (0,5):
                    self._stage(id,'ARM',armRejected=True,armResult=ack['result'])
                    reasons=[m['text'] for m in self.cache[code]['messages'] if m['text'].startswith(('Arm:','PreArm:'))][-4:]
                    raise FcuError(409,'飞控拒绝解锁，MAV_RESULT='+str(ack['result'])+('；'+ '；'.join(reasons) if reasons else '')+'；未绕过预解锁检查')
                if ack.get('command')==400 and ack.get('result')==0 and d['values'].get('armed'):
                    if auto:return self.auto.launch(id,code)
                    return {'verified':True,'armed':True,'detail':'任务已回读校验，飞控已确认解锁；未切换 AUTO、未启动任务'}
                self.cv.wait(.2)
            raise FcuError(504,'解锁结果未确认；不会自动重试，请核对实际状态')
