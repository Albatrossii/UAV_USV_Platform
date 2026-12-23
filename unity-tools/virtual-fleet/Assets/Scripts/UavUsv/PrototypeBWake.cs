using UnityEngine;
using UnityEngine.Rendering;

namespace UavUsv
{
    /// <summary>
    /// A world-space surface wake sampled from the displayed vessel motion.
    /// The vessel's local +X axis points toward the bow.
    /// </summary>
    [DisallowMultipleComponent]
    [DefaultExecutionOrder(12000)]
    public sealed class PrototypeBWake : MonoBehaviour
    {
        private const int Capacity = 64;
        private const int Bands = 8;
        private const int RowSize = Bands + 1;
        private const float MaximumHullLengths = 4.6f;
        private const float SampleHullLengths = .15f;
        private const float Lifetime = 7f;
        private const float SternDissipationSeconds = 2.6f;
        private const float TailDissipationSeconds = 1.05f;
        private const float SurfaceClearance = .05f;

        private struct WakeSample
        {
            public Vector3 center;
            public Vector3 side;
            public float createdAt;
            public float strength;
            public float distance;
            public float dissipationAtBirth;
        }

        private readonly WakeSample[] samples = new WakeSample[Capacity];
        private readonly Vector3[] vertices = new Vector3[(Capacity + 1) * RowSize];
        private readonly Vector3[] uv = new Vector3[(Capacity + 1) * RowSize];
        private readonly Color[] colors = new Color[(Capacity + 1) * RowSize];
        private readonly int[] indices = new int[Capacity * Bands * 6];
        private int first;
        private int count;
        private float hullLength = 1.5f;
        private float hullWidth = 1.1f;
        private float speedReferenceLength = 1.5f;
        private float filteredSpeed;
        private float dissipationTime;
        private WakeSample head;
        private float nextSampleDistance;
        private int meshRows;
        private Vector3 previousPosition;
        private Vector3 previousStern;
        private bool positionInitialized;
        private Transform hullVisual;
        private GameObject wakeObject;
        private Mesh mesh;
        private MeshRenderer meshRenderer;
        private Material material;
        private OceanSurface ocean;
        private Transform bowVisual;
        private BowFoam bowFoam;

        // Camera framing can ignore the wave displacement without moving the rendered hull.
        internal float VisualHeightOffset
        {
            get
            {
                Transform visual = hullVisual ? hullVisual : bowVisual;
                return visual ? visual.position.y - transform.position.y : 0f;
            }
        }

        public void SetBowVisual(Transform visual)
        {
            bowVisual = visual;
            EnsureBowFoam();
        }

        private void EnsureBowFoam()
        {
            if (bowVisual && wakeObject && bowFoam == null)
                bowFoam = new BowFoam(wakeObject.transform, ocean, hullLength, hullWidth);
        }

        // Dimensions are measured in displayed world units, including the model scale.
        public void Configure(Transform visual, float length, float width, float speedScale = 1f)
        {
            hullVisual = visual;
            hullLength = Mathf.Max(.1f, length);
            hullWidth = Mathf.Max(.1f, width);
            speedReferenceLength = hullLength * Mathf.Clamp(speedScale, .05f, 1f);
            ResetHistory();
        }

        private void Awake()
        {
            Shader shader = Resources.Load<Shader>("PrototypeBWake");
            if (!shader)
            {
                Debug.LogError("Prototype B wake shader is missing.", this);
                enabled = false;
                return;
            }

            ocean = FindObjectOfType<OceanSurface>();
            material = new Material(shader) { name = "Prototype B Surface Foam" };
            mesh = new Mesh { name = "Prototype B World Wake" };
            mesh.MarkDynamic();
            wakeObject = new GameObject(name + " Wake");
            wakeObject.transform.SetPositionAndRotation(Vector3.zero, Quaternion.identity);
            wakeObject.AddComponent<MeshFilter>().sharedMesh = mesh;
            meshRenderer = wakeObject.AddComponent<MeshRenderer>();
            meshRenderer.sharedMaterial = material;
            meshRenderer.shadowCastingMode = ShadowCastingMode.Off;
            meshRenderer.receiveShadows = false;
            meshRenderer.lightProbeUsage = LightProbeUsage.Off;
            meshRenderer.reflectionProbeUsage = ReflectionProbeUsage.Off;
            meshRenderer.enabled = false;

            int triangle = 0;
            for (int row = 0; row < Capacity; row++)
            for (int band = 0; band < Bands; band++)
            {
                int index = row * RowSize + band;
                indices[triangle++] = index;
                indices[triangle++] = index + RowSize;
                indices[triangle++] = index + 1;
                indices[triangle++] = index + 1;
                indices[triangle++] = index + RowSize;
                indices[triangle++] = index + RowSize + 1;
            }
        }

        private void OnEnable()
        {
            // A pooled boat may be configured while inactive, before Awake
            // creates its world-space mesh. Newly created boats do the reverse.
            EnsureBowFoam();
            ResetHistory();
        }

        private void LateUpdate()
        {
            if (!meshRenderer) return;
            float now = Time.unscaledTime;
            float deltaTime = Time.unscaledDeltaTime;
            Vector3 position = transform.position;
            Vector3 stern = SternPosition();
            float waterTime = Time.time;
            if (bowVisual && ocean)
            {
                Vector3 surface = position;
                surface.y = ocean.SampleHeight(position, waterTime) + .013f;
                bowVisual.position = surface;
            }
            if (hullVisual && ocean)
            {
                // Keep the visual hull on the rendered water while route coordinates stay on the fleet root.
                Vector3 waterline = position;
                waterline.y = ocean.SampleHeight(position, waterTime) + .018f;
                hullVisual.position = waterline;
            }
            if (!positionInitialized || deltaTime <= 0f)
            {
                previousPosition = position;
                previousStern = stern;
                positionInitialized = true;
                return;
            }

            Vector3 movement = position - previousPosition;
            movement.y = 0f;
            float distance = movement.magnitude;
            // Spawn/reset teleports start a fresh wake at the new location.
            if (distance > Mathf.Max(hullLength * 7f, 65f * Mathf.Min(deltaTime, .25f)))
            {
                ResetHistory();
                return;
            }

            float measuredSpeed = distance / deltaTime;
            filteredSpeed = Mathf.Lerp(filteredSpeed, measuredSpeed,
                1f - Mathf.Exp(-8f * deltaTime));
            if (bowVisual && bowFoam != null)
                bowFoam.Update(position, transform.right, filteredSpeed, waterTime, deltaTime);

            float emissionThreshold = speedReferenceLength * .028f;
            float coast = Mathf.InverseLerp(emissionThreshold, speedReferenceLength * .24f,
                Mathf.Min(measuredSpeed, filteredSpeed));
            float dissipating = 1f - Mathf.SmoothStep(0f, 1f, coast);
            if (count > 0)
            {
                // Time already spent dispersing stays with the foam, even when
                // interpolation briefly moves the stern again.
                dissipationTime += deltaTime * dissipating;
                if (dissipationTime - head.dissipationAtBirth >= SternDissipationSeconds)
                {
                    first = 0;
                    count = 0;
                    dissipationTime = 0f;
                }
            }

            if (measuredSpeed > emissionThreshold)
            {
                float emissionSpeed = Mathf.Min(filteredSpeed, measuredSpeed + speedReferenceLength * .07f);
                float normalizedSpeed = Mathf.InverseLerp(emissionThreshold, speedReferenceLength * .68f, emissionSpeed);
                float emissionRamp = Mathf.SmoothStep(0f, 1f, normalizedSpeed / .14f);
                float strength = Mathf.Pow(normalizedSpeed, .75f) * emissionRamp;
                SampleMovement(stern, now, deltaTime, strength);
            }
            previousPosition = position;
            previousStern = stern;
            TrimHistory(now);
            UpdateMesh(now, waterTime);
        }

        private float MaximumLength => hullLength * MaximumHullLengths;

        private Vector3 SternPosition()
        {
            // Do not apply the model scale a second time to the stern offset.
            Vector3 stern = hullVisual
                ? transform.TransformPoint(new Vector3(-hullLength * .46f, 0f, 0f))
                : transform.position - transform.right * (hullLength * .46f);
            stern.y = 0f;
            return stern;
        }

        private void SampleMovement(Vector3 stern, float now, float deltaTime, float strength)
        {
            Vector3 movement = stern - (count == 0 ? previousStern : head.center);
            float distance = movement.magnitude;
            // Low-speed motion at high frame rates can advance less than a millimetre per frame.
            // Preserve those samples; emission already has a speed threshold.
            if (distance < .000001f) return;

            float spacing = speedReferenceLength * SampleHullLengths;
            Vector3 side = Vector3.Cross(Vector3.up, movement / distance);
            if (count == 0)
            {
                head = new WakeSample
                {
                    center = previousStern,
                    side = side,
                    createdAt = now - deltaTime,
                    strength = strength,
                    dissipationAtBirth = dissipationTime
                };
                AddSample(head);
                nextSampleDistance = spacing;
            }

            WakeSample next = new WakeSample
            {
                center = stern,
                side = Vector3.Dot(side, head.side) < 0f ? -side : side,
                createdAt = now,
                strength = strength,
                distance = head.distance + distance,
                dissipationAtBirth = dissipationTime
            };
            // Uniform path distance keeps the same curved ribbon at different playback speeds.
            while (nextSampleDistance < next.distance)
            {
                float progress = (nextSampleDistance - head.distance) / distance;
                AddSample(Interpolate(head, next, Mathf.Clamp01(progress)));
                nextSampleDistance += spacing;
            }
            head = next;
        }

        private void TrimHistory(float now)
        {
            float limit = head.distance - MaximumLength;
            while (count > 1)
            {
                WakeSample next = samples[(first + 1) % Capacity];
                if (next.distance > limit && now - next.createdAt < Lifetime) break;
                first = (first + 1) % Capacity;
                count--;
            }
        }

        private static WakeSample Interpolate(WakeSample from, WakeSample to, float t)
        {
            return new WakeSample
            {
                center = Vector3.Lerp(from.center, to.center, t),
                side = Vector3.Lerp(from.side, to.side, t).normalized,
                createdAt = Mathf.Lerp(from.createdAt, to.createdAt, t),
                strength = Mathf.Lerp(from.strength, to.strength, t),
                distance = Mathf.Lerp(from.distance, to.distance, t),
                dissipationAtBirth = Mathf.Lerp(from.dissipationAtBirth, to.dissipationAtBirth, t)
            };
        }

        private void AddSample(WakeSample sample)
        {
            if (count == Capacity)
            {
                first = (first + 1) % Capacity;
                count--;
            }
            samples[(first + count) % Capacity] = sample;
            count++;
        }

        private void UpdateMesh(float now, float waterTime)
        {
            int rows = count + 1;
            if (count == 0 || head.distance - samples[first].distance <= .001f)
            {
                meshRenderer.enabled = false;
                return;
            }

            float startDistance = head.distance - MaximumLength;
            bool visible = false;
            for (int row = 0; row < rows; row++)
            {
                WakeSample sample = row == count ? head : samples[(first + row) % Capacity];
                if (row == 0 && sample.distance < startDistance)
                {
                    WakeSample next = count == 1 ? head : samples[(first + 1) % Capacity];
                    sample = Interpolate(sample, next, Mathf.InverseLerp(sample.distance, next.distance, startDistance));
                }

                float along = Mathf.InverseLerp(0f, MaximumLength, head.distance - sample.distance);
                float age = now - sample.createdAt;
                float older = Mathf.InverseLerp(0f, 4f, head.createdAt - sample.createdAt);
                float fadeDuration = Mathf.Lerp(SternDissipationSeconds, TailDissipationSeconds,
                    Mathf.Max(older, along));
                float dispersing = Mathf.Clamp01((dissipationTime - sample.dissipationAtBirth) / fadeDuration);
                float remaining = 1f - dispersing;
                float dissipationFade = remaining * remaining;
                float diffusion = 1f - dissipationFade;
                float spread = hullWidth * (.58f + .24f * along + .13f * Mathf.Clamp01(age / 3f) + .15f * diffusion);
                float lengthFade = 1f - Mathf.SmoothStep(0f, 1f, Mathf.InverseLerp(.40f, 1f, along));
                float ageFade = 1f - Mathf.SmoothStep(0f, 1f, Mathf.InverseLerp(.9f, Lifetime, age));
                float distanceFromOldest = sample.distance - samples[first].distance;
                float startFade = Mathf.SmoothStep(0f, 1f, distanceFromOldest / (speedReferenceLength * .34f));
                // This fade has a visible slope from the first frame at rest.
                float visibility = sample.strength * lengthFade * ageFade * startFade * dissipationFade;
                visible |= visibility > 0f;
                for (int band = 0; band < RowSize; band++)
                {
                    float across = band * 2f / Bands - 1f;
                    int index = row * RowSize + band;
                    Vector3 point = sample.center + sample.side * (across * spread);
                    point.y = ocean ? ocean.SampleHeight(point, waterTime) + SurfaceClearance : .065f;
                    vertices[index] = point;
                    uv[index] = new Vector3(across, along, diffusion);
                    colors[index] = new Color(1f, 1f, 1f, visibility);
                }
            }

            meshRenderer.enabled = visible;
            if (!visible) return;

            int vertexCount = rows * RowSize;
            if (meshRows != rows) mesh.Clear(false);
            mesh.SetVertices(vertices, 0, vertexCount);
            mesh.SetUVs(0, uv, 0, vertexCount);
            mesh.SetColors(colors, 0, vertexCount);
            if (meshRows != rows)
            {
                mesh.SetIndices(indices, 0, (rows - 1) * Bands * 6,
                    MeshTopology.Triangles, 0, false);
                meshRows = rows;
            }
            mesh.RecalculateBounds();
        }

        private void ResetHistory()
        {
            bowFoam?.Clear();
            first = 0;
            count = 0;
            filteredSpeed = 0f;
            dissipationTime = 0f;
            head = default;
            nextSampleDistance = 0f;
            previousPosition = transform.position;
            previousStern = SternPosition();
            // Replay models without a separate floating visual can be repositioned
            // after factory placement or OnEnable. Sample their first displayed pose.
            positionInitialized = hullVisual != null;
            if (meshRenderer) meshRenderer.enabled = false;
        }

        private void OnDisable()
        {
            ResetHistory();
        }

        private void OnDestroy()
        {
            bowFoam?.Dispose();
            if (wakeObject) Destroy(wakeObject);
            if (mesh) Destroy(mesh);
            if (material) Destroy(material);
        }
    }
}
