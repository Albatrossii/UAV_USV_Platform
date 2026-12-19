using System.Collections.Generic;
using UnityEngine;

namespace UavUsv.PlatformTools
{
    // A single continuous overview. An opening group shot widens once,
    // then stays wide through holds, pauses and manual camera inspection.
    internal sealed class FleetReplayShot
    {
        private const float RevealSeconds = .80f;
        private readonly Dictionary<VirtualFleetDeviceState, Vector2> origins =
            new Dictionary<VirtualFleetDeviceState, Vector2>();
        private readonly HashSet<VirtualFleetDeviceState> pending = new HashSet<VirtualFleetDeviceState>();
        private bool running, stopped, revealed;
        private float progress;
        public float Expansion => Mathf.SmoothStep(0f, 1f, progress);
        public bool ResponseOverview { get; private set; }

        // A level on each replay frame survives skipped packets and reloads.
        // Repeated frames never restart the move or change the user's mode.
        public void BeginResponseOverview()
        {
            ResponseOverview = true;
            revealed = true;
        }

        public void Reset()
        {
            origins.Clear();
            pending.Clear();
            running = stopped = revealed = false;
            ResponseOverview = false;
            progress = 0f;
        }

        public void OnMission(string state)
        {
            if (state == "RESET") { Reset(); return; }
            if (state == "RUNNING" && stopped) Reset();
            if (state == "RUNNING" && !running && !revealed)
            {
                origins.Clear();
                pending.Clear();
            }
            running = state == "RUNNING";
            stopped = state == "STOPPED";
        }

        public static bool Visible(VirtualFleetDeviceState actor)
        {
            return actor != null && actor.transform && actor.transform.gameObject.activeInHierarchy &&
                   actor.hasDesiredPose && actor.status != "HIDDEN";
        }

        // Read animation samples, never wave displacement or renderer easing.
        // Compare with the original pose so slow replays and sparse 32x frames
        // both trigger the same shot, without counting duplicate packets.
        public void Observe(VirtualFleetManager fleet, float deltaTime)
        {
            if (!fleet) return;
            if (!revealed)
            {
                for (int i = 0; i < fleet.Targets.Count; ++i)
                {
                    var actor = fleet.Targets[i];
                    if (!Visible(actor) || ChaseCamera.IsProtectedName(actor.deviceCode)) continue;
                    Vector2 point = new Vector2(actor.desiredPosition.x, actor.desiredPosition.z);
                    if (!origins.TryGetValue(actor, out Vector2 origin))
                    {
                        origins[actor] = point;
                        continue;
                    }
                    if ((point - origin).sqrMagnitude < .05f * .05f) continue;
                    // A restored iframe can receive poses without another start
                    // message. Ignore one placement but accept continued motion.
                    if (!running && pending.Add(actor))
                    {
                        origins[actor] = point;
                        continue;
                    }
                    revealed = true;
                    break;
                }
            }
            if (revealed)
                progress = Mathf.MoveTowards(progress, 1f, Mathf.Clamp(deltaTime, 0f, .1f) / RevealSeconds);
        }
    }
}
