using System;
using System.Runtime.InteropServices;
using UnityEngine;

namespace UavUsv
{
    // Sample after both the camera and fleet have updated. The report only
    // describes the virtual scene and never changes a transform.
    [DefaultExecutionOrder(11000)]
    public sealed class VirtualFleetTargetView : MonoBehaviour
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        [DllImport("__Internal")]
        private static extern void VueWebGlPostMessage(string message);
#endif

        [Serializable]
        private sealed class Envelope
        {
            public string type = "virtualFleetTargetView";
            public ViewFrame payload = new ViewFrame();
        }

        [Serializable]
        private sealed class ViewFrame
        {
            public long runId, sequence, sample;
            public float aspect;
            public float[] projection = new float[16];
            public Target[] targets = { new Target(), new Target(), new Target() };
        }

        [Serializable]
        private sealed class Target
        {
            public string code;
            public float x, y, z, heading;
        }

        private readonly Envelope report = new Envelope();
        private VirtualFleetScenarioController controller;
        private double nextReport;

        public void Initialize(VirtualFleetScenarioController runtime)
        {
            controller = runtime;
        }

        private void LateUpdate()
        {
#if UNITY_WEBGL && !UNITY_EDITOR
            if (!controller || !controller.FleetManager || controller.CurrentRunId <= 0
                || Time.realtimeSinceStartupAsDouble < nextReport)
                return;
            var targets = controller.FleetManager.Targets;
            if (targets.Count != 3) return;
            Camera camera = Camera.main;
            if (!camera || !camera.isActiveAndEnabled) return;

            ViewFrame frame = report.payload;
            for (int i = 0; i < targets.Count; i++)
            {
                var device = targets[i];
                if (device == null || !device.transform || !device.transform.gameObject.activeInHierarchy
                    || !(device.deviceCode.StartsWith("THREAT-", StringComparison.Ordinal)
                        || device.deviceCode.StartsWith("PROTECTED-", StringComparison.Ordinal)))
                    return;
                Transform model = device.transform;
                Vector3 enu = Coordinates.PresentationToEnu(model.position);
                Vector3 bow = model.right;
                Target item = frame.targets[i];
                item.code = device.deviceCode;
                item.x = enu.x;
                item.y = enu.y;
                item.z = enu.z;
                item.heading = Mathf.Atan2(bow.z, bow.x) * Mathf.Rad2Deg;
            }

            // Integer matrix indexing below is row-major on the wire. Input
            // vectors use Unity's axis order (east, up, north) in ENU metres.
            Matrix4x4 projection = camera.projectionMatrix * camera.worldToCameraMatrix
                * Matrix4x4.Scale(Vector3.one * Coordinates.PresentationCoordinateScale);
            for (int row = 0; row < 4; row++)
                for (int col = 0; col < 4; col++)
                    frame.projection[row * 4 + col] = projection[row, col];
            frame.runId = controller.CurrentRunId;
            frame.sequence = controller.LastAppliedSequence;
            frame.sample++;
            frame.aspect = camera.aspect;
            nextReport = Time.realtimeSinceStartupAsDouble + .04;
            VueWebGlPostMessage(JsonUtility.ToJson(report));
#endif
        }
    }
}
