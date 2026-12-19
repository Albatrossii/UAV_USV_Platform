using System.Collections.Generic;
using UnityEngine;

namespace UavUsv.PlatformTools
{
    // Screen-space annotations only. Read the same pose/status as the rendered fleet.
    internal sealed class ReplayBoatLabels
    {
        private readonly Dictionary<Transform, Rect> hulls = new Dictionary<Transform, Rect>();
        private readonly List<Rect> occupied = new List<Rect>(14);
        private GUIStyle heading, caption;
        private readonly Dictionary<Transform, Vector2> mastTops = new Dictionary<Transform, Vector2>();
        private static readonly Color Red = new Color32(255, 77, 90, 255);
        private readonly GUIContent content = new GUIContent();
        private readonly FleetDeviceLabels devices = new FleetDeviceLabels();

        // Place friendly badges last so existing target annotations retain priority.
        public void DrawDevices(VirtualFleetManager fleet, Transform followed)
        {
            devices.Draw(fleet, followed, hulls, occupied);
        }

        public void Begin(Rect protectedLabel)
        {
            hulls.Clear();
            mastTops.Clear();
            occupied.Clear();
            if (protectedLabel.width > 0f) occupied.Add(protectedLabel);
        }

        public void Reserve(Camera camera, Transform subject, Bounds bounds)
        {
            Vector3 center = camera.WorldToScreenPoint(bounds.center);
            if (center.z < camera.nearClipPlane || center.x < 0 || center.x > Screen.width ||
                center.y < 0 || center.y > Screen.height) return;

            Vector2 lo = new Vector2(Screen.width, Screen.height), hi = Vector2.zero;
            for (int i = 0; i < 8; ++i)
            {
                Vector3 p = camera.WorldToScreenPoint(bounds.center + Vector3.Scale(bounds.extents,
                    new Vector3((i & 1) == 0 ? -1 : 1, (i & 2) == 0 ? -1 : 1, (i & 4) == 0 ? -1 : 1)));
                if (p.z < camera.nearClipPlane) return;
                Vector2 q = new Vector2(p.x, Screen.height - p.y);
                lo = Vector2.Min(lo, q);
                hi = Vector2.Max(hi, q);
            }
            Rect box = Rect.MinMaxRect(lo.x - 3f, lo.y - 3f, hi.x + 3f, hi.y + 3f);
            // The forward mast is much lower in the image than the highest
            // corner of a rotated bounding box. End the line at the lamp.
            Vector3 mast = subject.position + subject.right * (2.97f * subject.lossyScale.x);
            mast.y = bounds.max.y;
            Vector3 projected = camera.WorldToScreenPoint(mast);
            mastTops[subject] = new Vector2(projected.x, Screen.height - projected.y - 3f);
            occupied.Add(box);
            hulls[subject] = box;
        }

        public void Draw(IReadOnlyList<VirtualFleetDeviceState> targets)
        {
            Color previous = GUI.color;
            if (heading == null)
            {
                heading = new GUIStyle(GUI.skin.label) { alignment = TextAnchor.MiddleCenter,
                    fontStyle = FontStyle.Bold, padding = new RectOffset(), wordWrap = false };
                caption = new GUIStyle(heading) { fontStyle = FontStyle.Normal };
                heading.normal.textColor = Color.white;
                caption.normal.textColor = Red;
            }
            for (int i = 0; i < targets.Count; ++i)
            {
                var state = targets[i];
                if (state == null || !state.transform ||
                    (state.deviceCode != "THREAT-001" && state.deviceCode != "THREAT-002") ||
                    state.status == "HIDDEN" || state.status == "WAITING" ||
                    !hulls.TryGetValue(state.transform, out var hull)) continue;

                float scale = Mathf.Clamp(Mathf.Sqrt(Screen.height / 640f), .88f, 1.45f);
                float close = Mathf.SmoothStep(0, 1, (hull.width / scale - 50f) / 95f);
                heading.fontSize = Mathf.RoundToInt((13f + 2f * close) * scale);
                caption.fontSize = Mathf.RoundToInt((11f + close) * scale);
                content.text = state.status;
                float w = Mathf.Ceil(Mathf.Max((104f + close * 10f) * scale, caption.CalcSize(content).x + 14f));
                float h = Mathf.Round((36f + close * 5f) * scale);
                if (!FindSlot(hull, w, h, scale * (15f + 24f * close), out Rect label)) continue;
                occupied.Add(Rect.MinMaxRect(label.xMin - 4, label.yMin - 4, label.xMax + 4, label.yMax + 4));
                Vector2 start = label.yMax <= hull.yMin ? mastTops[state.transform] : Nearest(hull, label.center);
                Line(start, Nearest(label, start), new Color(.8f, .54f, .56f, .54f));
                Fill(label, new Color(.013f, .010f, .020f, .92f));
                Color border = new Color(Red.r, .095f, .125f, .89f);
                Fill(new Rect(label.x, label.y, w, 1f), border);
                Fill(new Rect(label.x, label.yMax - 1, w, 1f), border);
                Fill(new Rect(label.x, label.y, 1f, h), border);
                Fill(new Rect(label.xMax - 1, label.y, 1f, h), border);
                GUI.color = Color.white;
                GUI.Label(new Rect(label.x, label.y + 1, w, h * .52f), state.deviceCode, heading);
                GUI.Label(new Rect(label.x, label.y + h * .47f, w, h * .49f), content, caption);
            }
            GUI.color = previous;
        }

        private bool FindSlot(Rect hull, float w, float h, float gap, out Rect result)
        {
            result = default;
            if (Screen.width < w + 12 || Screen.height < h + 12) return false;
            for (int i = 0; i < 12; ++i)
            {
                int side = i % 4;
                float shift = i < 4 ? 0f : i < 8 ? .86f : -.86f;
                float x = side < 2 ? hull.center.x + w * (shift - .5f) :
                    side == 2 ? hull.xMax + gap : hull.x - gap - w;
                float y = side < 2 ? (side == 0 ? hull.y - gap - h : hull.yMax + gap) :
                    hull.center.y + h * (shift - .5f);
                result = new Rect(Mathf.Round(Mathf.Clamp(x, 6f, Screen.width - w - 6f)),
                    Mathf.Round(Mathf.Clamp(y, 6f, Screen.height - h - 6f)), w, h);
                bool free = true;
                foreach (var box in occupied)
                    if (box.Overlaps(result)) { free = false; break; }
                if (free) return true;
            }
            return false;
        }

        private static Vector2 Nearest(Rect r, Vector2 point) =>
            new Vector2(Mathf.Clamp(point.x, r.xMin, r.xMax), Mathf.Clamp(point.y, r.yMin, r.yMax));

        private static void Fill(Rect r, Color color)
        {
            GUI.color = color;
            GUI.DrawTexture(r, Texture2D.whiteTexture);
        }

        private static void Line(Vector2 a, Vector2 b, Color color)
        {
            var matrix = GUI.matrix;
            Vector2 d = b - a;
            GUIUtility.RotateAroundPivot(Mathf.Atan2(d.y, d.x) * Mathf.Rad2Deg, a);
            Fill(new Rect(a.x, a.y, d.magnitude, 1f), color);
            GUI.matrix = matrix;
        }
    }
}
