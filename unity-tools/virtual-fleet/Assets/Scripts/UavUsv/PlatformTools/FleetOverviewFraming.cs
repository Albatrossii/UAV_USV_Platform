using System.Collections.Generic;
using UnityEngine;

namespace UavUsv.PlatformTools
{
    // Fit the display bounds at every step of the orbit, including the opening formation.
    internal sealed class FleetOverviewFraming
    {
        public const float VerticalFov = 41f;
        private static readonly float TanY = Mathf.Tan(VerticalFov * .5f * Mathf.Deg2Rad);
        private const float PreferredLimit = 1.20f;
        private const float ResponsePitch = 20f;
        private const float TransitionSeconds = 1.4f;
        private float transitionTime, entryPitch;
        private float yaw, pitch, targetYaw, targetPitch, radius, nextSearch;
        private Vector3 pivot;
        private bool initialized;

        public void Reset()
        {
            initialized = false;
            transitionTime = 0f;
        }

        private struct Frame
        {
            public Quaternion rotation;
            public Vector3 center;
            public float distance;
        }

        // In camera coordinates, a point must satisfy
        // left * depth <= x - centreX <= right * depth. Intersecting all
        // these intervals gives both the closest legal distance and the
        // range of pivots that keep every corner on screen at that distance.
        private static Frame Fit(List<Vector3> points, float aspect, float inset,
            float yaw, float pitch, float minRadius, float near)
        {
            Quaternion rotation = Quaternion.Euler(pitch, yaw, 0f);
            Quaternion inverse = Quaternion.Inverse(rotation);
            float left = (2f * Mathf.Max(.055f, inset) - 1f) * aspect * TanY;
            float right = (1f - 2f * Mathf.Max(.055f, -inset)) * aspect * TanY;
            float bottom = -.86f * TanY, top = .80f * TanY;
            float x0 = float.NegativeInfinity, x1 = float.PositiveInfinity;
            float y0 = float.NegativeInfinity, y1 = float.PositiveInfinity;
            float z0 = float.PositiveInfinity, z1 = float.NegativeInfinity;
            foreach (Vector3 p in points)
            {
                Vector3 q = inverse * p;
                x0 = Mathf.Max(x0, q.x - right * q.z);
                x1 = Mathf.Min(x1, q.x - left * q.z);
                y0 = Mathf.Max(y0, q.y - top * q.z);
                y1 = Mathf.Min(y1, q.y - bottom * q.z);
                z0 = Mathf.Min(z0, q.z);
                z1 = Mathf.Max(z1, q.z);
            }

            float z = (z0 + z1) * .5f;
            float back = Mathf.Max((x0 - x1) / (right - left), (y0 - y1) / (top - bottom));
            back = Mathf.Max(back, Mathf.Max(minRadius - z, near - z0));
            Vector3 center = new Vector3((x0 + x1 - (left + right) * back) * .5f,
                (y0 + y1 - (bottom + top) * back) * .5f, z);
            return new Frame { rotation = rotation, center = rotation * center, distance = z + back };
        }

        // Prefer distinct silhouettes over a small saving in lens distance.
        // Each consecutive group of eight points is one renderer bounds box.
        private readonly Vector2[] screen = new Vector2[32];
        private float OverlapCost(List<Vector3> points, Frame frame)
        {
            Quaternion inverse = Quaternion.Inverse(frame.rotation);
            float penalty = 0f;
            int count = Mathf.Min(screen.Length, points.Count / 8);
            for (int i = 0; i < count; ++i)
            {
                Vector3 center = (points[i * 8] + points[i * 8 + 7]) * .5f;
                Vector3 p = inverse * (center - frame.center);
                screen[i] = new Vector2(p.x, p.y) / Mathf.Max(.01f, (p.z + frame.distance) * (2f * TanY));
                for (int j = 0; j < i; ++j)
                {
                    float separation = (screen[i] - screen[j]).sqrMagnitude;
                    if (separation < .0081f) penalty += .21f * (1f - separation / .0081f);
                }
            }
            return penalty;
        }

        public void Solve(List<Vector3> points, float aspect, float inset, float baseline,
            float near, bool responseOverview, float deltaTime, out Vector3 position, out Vector3 focus)
        {
            float dt = Mathf.Clamp(deltaTime, 0f, .1f);
            baseline = Mathf.Max(12f, baseline);
            float floor = Mathf.Max(12f, baseline * .90f);
            if (!initialized || (!responseOverview && Time.unscaledTime >= nextSearch))
            {
                nextSearch = Time.unscaledTime + .38f;
                float best = float.PositiveInfinity;
                // Test the incumbent first. Do not change direction for a
                // marginal improvement as the hulls bob and turn.
                float refYaw = initialized ? targetYaw : -48f;
                float refPitch = initialized ? targetPitch : 38f;
                // Choose the opening angle once. After that only examine nearby
                // directions, so passing subjects never trigger a reverse angle.
                int steps = !initialized ? 48 : 10;
                for (int i = -1; i < (steps + 1) * 5; ++i)
                {
                    float az = i < 0 ? refYaw :
                        (steps == 48 ? -165f : refYaw - 25f) + (i % (steps + 1)) * 5f;
                    float el = i < 0 ? refPitch : 28f + (i / (steps + 1)) * 5f;
                    Frame candidate = Fit(points, aspect, inset, az, el, floor, near);
                    float ratio = candidate.distance / baseline;
                    float cost = ratio + Mathf.Max(0f, ratio - PreferredLimit) * 2f
                        + Mathf.Abs(el - 38f) * .014f + OverlapCost(points, candidate);
                    cost += Mathf.Abs(Mathf.DeltaAngle(refYaw, az)) * (initialized ? .0022f : .0012f);
                    if (initialized && i >= 0) cost += .035f;
                    if (cost >= best) continue;
                    best = cost;
                    targetYaw = az;
                    targetPitch = el;
                }
            }
            if (!initialized) { yaw = targetYaw; pitch = targetPitch; }
            if (responseOverview)
            {
                // Keep the horizontal bearing steady as the camera settles into
                // the lower, side-on overview.
                if (transitionTime == 0f) entryPitch = pitch;
                transitionTime = Mathf.Min(TransitionSeconds, transitionTime + dt);
                pitch = Mathf.SmoothStep(entryPitch, ResponsePitch, transitionTime / TransitionSeconds);
            }
            else
            {
                transitionTime = 0f;
                if (initialized)
                {
                    yaw = Mathf.MoveTowardsAngle(yaw, targetYaw, dt * 8f);
                    pitch = Mathf.MoveTowards(pitch, targetPitch, dt * 4f);
                }
            }
            Frame fit = Fit(points, aspect, inset, yaw, pitch, floor, near);
            // Expand immediately when a hull would leave the frame. The newly
            // included models already ease into the fit in CalculateOverview.
            float wanted = fit.distance * 1.03f;
            if (!initialized) { pivot = fit.center; radius = wanted; }
            else
            {
                float ease = 1f - Mathf.Exp(-6f * dt);
                radius = Mathf.Max(wanted, Mathf.Lerp(radius, wanted, 1f - Mathf.Exp(-1.9f * dt)));
                Vector3 residual = Quaternion.Inverse(fit.rotation) *
                    Vector3.ClampMagnitude(pivot - fit.center, fit.distance * .010f);
                // On a narrow viewport even a tiny lag can push a hull
                // under the chart. Spend only the spare depth on smoothing.
                float slack = Mathf.Max(0f, radius - fit.distance - residual.z) * TanY;
                float horizontal = slack * aspect * (1f - 2f * Mathf.Max(.055f, Mathf.Abs(inset)));
                residual.x = Mathf.Clamp(residual.x, -horizontal, horizontal);
                residual.y = Mathf.Clamp(residual.y, -.8f * slack, .8f * slack);
                pivot = fit.center + fit.rotation * residual * (1f - ease);
            }
            initialized = true;
            focus = pivot;
            position = focus + fit.rotation * Vector3.back * radius;
        }
    }
}
