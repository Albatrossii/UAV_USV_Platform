using System.Collections.Generic;
using UnityEngine;

namespace UavUsv.PlatformTools
{
    // Uses the projected model bounds collected for the target labels in this repaint.
    internal sealed class FleetDeviceLabels
    {
        private static readonly Color Air = new Color32(94, 244, 242, 255);
        private static readonly Color Sea = new Color32(145, 214, 255, 255);
        private static readonly Color Panel = new Color32(4, 20, 29, 224);
        private readonly GUIContent code = new GUIContent();
        private GUIStyle font;
        private static Texture2D rotor, boat;

        private struct Placement
        {
            public Vector2 offset;
            public int frame;
            public int slot;
        }
        private readonly Dictionary<Transform, Placement> history = new Dictionary<Transform, Placement>();
        private readonly List<Rect> leaders = new List<Rect>(6);

        public void Draw(VirtualFleetManager fleet, Transform followed,
            Dictionary<Transform, Rect> hulls, List<Rect> occupied)
        {
            if (font == null)
            {
                font = new GUIStyle(GUI.skin.label) { alignment = TextAnchor.MiddleLeft,
                    fontStyle = FontStyle.Bold, wordWrap = false, padding = new RectOffset() };
                font.normal.textColor = Color.white;
            }
            if (!rotor) rotor = Icon(true);
            if (!boat) boat = Icon(false);
            if (history.Count > 256) history.Clear();
            leaders.Clear();
            Color previous = GUI.color;
            float scale = Mathf.Clamp(Mathf.Sqrt(Screen.height / 620f), .88f, 1.35f);
            DrawGroup(fleet.Uavs, true, followed, hulls, occupied, scale);
            DrawGroup(fleet.Usvs, false, followed, hulls, occupied, scale);
            GUI.color = previous;
        }

        private void DrawGroup(IReadOnlyList<VirtualFleetDeviceState> group, bool air, Transform followed,
            Dictionary<Transform, Rect> hulls, List<Rect> occupied, float scale)
        {
            Color tint = air ? Air : Sea;
            for (int i = 0; i < group.Count; ++i)
            {
                var state = group[i];
                if (state == null || !state.transform || state.status == "HIDDEN" ||
                    !hulls.TryGetValue(state.transform, out Rect hull)) continue;
                bool compact = state.transform == followed;
                float close = Mathf.SmoothStep(0, 1, (hull.width / scale - 36f) / 105f);
                font.fontSize = Mathf.RoundToInt((compact ? 13f : 14f + close) * scale);
                code.text = state.deviceCode;
                float icon = compact ? 0 : Mathf.Round(17f * scale);
                float inset = Mathf.Round(9f * scale);
                float left = inset + (compact ? 0f : icon + Mathf.Round(6f * scale));
                float width = Mathf.Ceil(left + font.CalcSize(code).x + inset);
                float height = Mathf.Round((compact ? 24f : 27f + close * 2f) * scale);
                if (!Place(state.transform, hull, width, height, scale, occupied, out Rect tag)) continue;
                occupied.Add(new Rect(tag.x - 4, tag.y - 3, width + 8, height + 6));
                Vector2 end = Nearest(tag, hull.center);
                Vector2 start = Nearest(hull, end);
                if (!compact)
                {
                    Line(start, end, tint);
                    leaders.Add(Rect.MinMaxRect(Mathf.Min(start.x, end.x) - 1, Mathf.Min(start.y, end.y) - 1,
                        Mathf.Max(start.x, end.x) + 1, Mathf.Max(start.y, end.y) + 1));
                }
                GUI.color = Color.white;
                float radius = Mathf.Round(5 * scale);
                GUI.DrawTexture(tag, Texture2D.whiteTexture, ScaleMode.StretchToFill, true, 0f, Panel, 0f, radius);
                GUI.DrawTexture(tag, Texture2D.whiteTexture, ScaleMode.StretchToFill, true, 0f,
                    new Color(tint.r, tint.g, tint.b, .78f), 1f, radius);
                GUI.color = tint;
                if (!compact)
                    GUI.DrawTexture(new Rect(tag.x + inset, tag.y + Mathf.Round((height - icon) * .5f),
                        icon, icon), air ? rotor : boat);
                GUI.Label(new Rect(tag.x + left, tag.y, width - left, height), code, font);
            }
        }

        private bool Free(Rect rect, List<Rect> occupied)
        {
            foreach (Rect obstacle in occupied)
                if (obstacle.Overlaps(rect)) return false;
            foreach (Rect line in leaders)
                if (line.Overlaps(rect)) return false;
            return true;
        }

        // Prefer a short vertical stem. Slide to either side before using a second row.
        // Remember the slot relative to the model, so a pan never detaches the tag.
        private bool Place(Transform subject, Rect hull, float w, float h, float scale,
            List<Rect> occupied, out Rect best)
        {
            best = default;
            const float pad = 7;
            if (Screen.width < w + pad * 2 || Screen.height < h + pad * 2) return false;
            float gap = 13 * scale;
            Vector2 center = hull.center;
            bool recent = history.TryGetValue(subject, out Placement last) && last.frame >= Time.frameCount - 1;
            float score = float.PositiveInfinity;
            int slot = -1;
            // Allow for the platform's floating telemetry card on the upper left.
            float cardWidth = Mathf.Min(320f, Screen.width * .42f) + 24f;
            for (int n = 0; n < 30; n++)
            {
                int side = n % 6;
                float row = (n / 6) * (h + 6f);
                float x = center.x - .5f * w;
                float y = side == 1 ? hull.yMax + gap + row : hull.yMin - gap - h - row;
                if (side == 2 || side == 3) x += (side == 2 ? .66f : -.66f) * w;
                if (side >= 4)
                {
                    x = side == 4 ? hull.xMax + gap : hull.xMin - gap - w;
                    y = center.y - .5f * h + (n / 6 % 2 == 1 ? -1 : 1) * row;
                }
                var candidate = new Rect(Mathf.Round(Mathf.Clamp(x, pad, Screen.width - w - pad)),
                    Mathf.Round(Mathf.Clamp(y, pad, Screen.height - h - pad)), w, h);
                if (!Free(candidate, occupied)) continue;
                float cost = (candidate.center - center).magnitude + (side == 0 ? 0 : 14) + row * .35f;
                if (candidate.x < cardWidth && candidate.y < 346f)
                    cost += candidate.y < 65f ? 140 : 65;
                if (recent && last.slot == n) cost -= 17f;
                if (cost >= score) continue;
                // Penalize stems crossing another model or an existing tag.
                Vector2 end = Nearest(candidate, center);
                Vector2 start = Nearest(hull, end);
                foreach (Rect box in occupied)
                {
                    if (box == hull) continue;
                    if (box.Contains(Vector2.Lerp(start,end,.25f)) || box.Contains((start+end)*.5f) ||
                        box.Contains(Vector2.Lerp(start,end,.75f))) { cost += 90; break; }
                }
                if (cost >= score) continue;
                score = cost;
                best = candidate;
                slot = n;
                if (n == 0 && cost <= center.y - candidate.center.y && (!recent || last.slot == 0)) break;
            }
            if (slot < 0) return false;
            if (recent)
            {
                // Smooth changes in propeller bounds and free space, never interpolate
                // across a hull, another badge or an edge during a camera transition.
                Rect next = best;
                next.center = center + Vector2.Lerp(last.offset, best.center - center,
                    1f - Mathf.Exp(-18f * Time.unscaledDeltaTime));
                if (next.x >= pad && next.y >= pad && next.xMax <= Screen.width-pad &&
                    next.yMax <= Screen.height-pad && Free(next, occupied))
                {
                    best = next;
                }
            }
            history[subject] = new Placement { frame = Time.frameCount, offset = best.center - center, slot = slot };
            best.x = Mathf.Round(best.x);
            best.y = Mathf.Round(best.y);
            return true;
        }

        private static Vector2 Nearest(Rect r, Vector2 p) =>
            new Vector2(Mathf.Clamp(p.x, r.xMin, r.xMax), Mathf.Clamp(p.y, r.yMin, r.yMax));

        private static void Line(Vector2 a, Vector2 b, Color color)
        {
            Matrix4x4 original = GUI.matrix;
            Vector2 delta = b - a;
            GUI.color = new Color(color.r, color.g, color.b, .72f);
            GUIUtility.RotateAroundPivot(Mathf.Atan2(delta.y, delta.x) * Mathf.Rad2Deg, a);
            GUI.DrawTexture(new Rect(a.x, a.y, delta.magnitude, 1f), Texture2D.whiteTexture);
            GUI.matrix = original;
        }

        // Two cached alpha masks keep the glyphs sharp at different pixel ratios
        // without an icon font or a draw call for every stroke.
        private static Texture2D Icon(bool air)
        {
            const int size = 64;
            var texture = new Texture2D(size, size, TextureFormat.RGBA32, true)
            {
                name = air ? "Rotor badge" : "Hull badge",
                hideFlags = HideFlags.HideAndDontSave,
                wrapMode = TextureWrapMode.Clamp,
                filterMode = FilterMode.Trilinear
            };
            var pixels = new Color32[size * size];
            for (int j = 0; j < size; j++)
            for (int i = 0; i < size; i++)
            {
                float x = Mathf.Abs((i + .5f) / size * 24 - 12);
                float y = (j + .5f) / size * 24 - 12;
                bool filled;
                if (air)
                {
                    float v = Mathf.Abs(y);
                    float ring = new Vector2(x - 6.8f, v - 6.8f).magnitude;
                    filled = Mathf.Abs(ring - 3.65f) < 1.05f ||
                        (x <= 5 && Mathf.Abs(x - v) < 1.45f) || (x < 2.3f && v < 3);
                }
                else
                {
                    filled = (x < 1 && ((y > -5 && y < 4) || (y > 7 && y < 11))) ||
                        (x < 7 && Mathf.Abs(y - 7) < 1) || (Mathf.Abs(x-6) < 1 && y > 2 && y < 7) ||
                        (x < 11 && Mathf.Abs(y - 4 + x * .31f) < 1) ||
                        (y < 1 && y > -6 && Mathf.Abs(x - 10 - y * .45f) < 1.1f) ||
                        (x < 11 && Mathf.Abs(y + 8.3f - Mathf.Cos(x * 1.05f)) < 1.15f);
                }
                pixels[j * size + i] = new Color32(255, 255, 255, filled ? (byte)255 : (byte)0);
            }
            texture.SetPixels32(pixels);
            texture.Apply(true, true);
            return texture;
        }
    }
}
