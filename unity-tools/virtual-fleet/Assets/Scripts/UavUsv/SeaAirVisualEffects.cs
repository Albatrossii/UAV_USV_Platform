using System.Collections.Generic;
using UnityEngine;

namespace UavUsv
{
    // Presentation only. Fleet movement and mission state remain authoritative elsewhere.
    public sealed class SeaAirVisualEffects : MonoBehaviour
    {
        private VirtualFleetManager fleet;
        private readonly Dictionary<Transform, GameObject> shadows = new Dictionary<Transform, GameObject>();
        private readonly Dictionary<Transform, TrailRenderer> airTrails = new Dictionary<Transform, TrailRenderer>();
        private readonly Dictionary<Transform, ParticleSystem> wakes = new Dictionary<Transform, ParticleSystem>();
        private readonly Dictionary<Transform, Vector3> previousVesselPositions = new Dictionary<Transform, Vector3>();
        private Material shadowMaterial;
        private Material trailMaterial;
        private Material wakeMaterial;
        private Texture2D softDisc;
        private const float SeaLevel = .015f;

        public void Configure(VirtualFleetManager manager) { fleet = manager; }

        private void Start()
        {
            block = new MaterialPropertyBlock();
            Shader transparent = Shader.Find("Particles/Standard Unlit");
            if (!transparent) transparent = Shader.Find("Sprites/Default");
            if (!transparent) { enabled = false; return; }
            softDisc = new Texture2D(64, 64, TextureFormat.RGBA32, false);
            softDisc.wrapMode = TextureWrapMode.Clamp;
            for (int y = 0; y < 64; y++) for (int x = 0; x < 64; x++)
            {
                float r = Vector2.Distance(new Vector2(x, y), new Vector2(31.5f, 31.5f)) / 31.5f;
                softDisc.SetPixel(x, y, new Color(1, 1, 1, Mathf.Pow(Mathf.Clamp01(1f - r), 2f)));
            }
            softDisc.Apply();
            shadowMaterial = new Material(transparent) { mainTexture = softDisc };
            trailMaterial = new Material(transparent);
            wakeMaterial = new Material(transparent) { mainTexture = softDisc };
        }

        private void LateUpdate()
        {
            if (!fleet || !shadowMaterial) return;
            foreach (var state in fleet.Uavs) if (state != null && state.transform)
            {
                Transform vehicle = state.transform;
                if (!shadows.TryGetValue(vehicle, out GameObject disc))
                {
                    disc = GameObject.CreatePrimitive(PrimitiveType.Quad);
                    disc.name = "UAV Blob Shadow";
                    Destroy(disc.GetComponent<Collider>());
                    disc.transform.rotation = Quaternion.Euler(90, 0, 0);
                    disc.GetComponent<Renderer>().sharedMaterial = shadowMaterial;
                    shadows.Add(vehicle, disc);
                    GameObject tail = new GameObject("UAV Air Trail");
                    tail.transform.SetParent(vehicle, false);
                    tail.transform.localPosition = new Vector3(0, .15f, -.45f);
                    var tr = tail.AddComponent<TrailRenderer>();
                    tr.material = trailMaterial;
                    tr.time = 4f;
                    tr.minVertexDistance = .2f;
                    tr.widthCurve = AnimationCurve.Linear(0, .02f, 1, .18f);
                    tr.colorGradient = Gradient(new Color(.30f, .93f, .92f, 0), new Color(.30f, .93f, .92f, .55f));
                    tr.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
                    airTrails.Add(vehicle, tr);
                }
                float height = Mathf.Max(0, vehicle.position.y - SeaLevel);
                bool airborne = height > 1f && vehicle.gameObject.activeInHierarchy;
                disc.SetActive(airborne);
                airTrails[vehicle].emitting = airborne;
                if (!airborne) continue;
                disc.transform.position = new Vector3(vehicle.position.x + Mathf.Min(height * .08f, 7f), SeaLevel + .19f,
                    vehicle.position.z - Mathf.Min(height * .08f, 7f));
                float size = Mathf.Min(5f, 1.4f + height * .015f);
                disc.transform.localScale = new Vector3(size, size, 1);
                float alpha = Mathf.Lerp(.45f, .15f, Mathf.Clamp01(height / 100f));
                disc.GetComponent<Renderer>().GetPropertyBlock(block);
                block.SetColor("_Color", new Color(0, 0, 0, alpha));
                disc.GetComponent<Renderer>().SetPropertyBlock(block);
            }
            foreach (var state in fleet.Usvs) if (state != null && state.transform) EnsureWake(state.transform);
            foreach (var state in fleet.Targets) if (state != null && state.transform) EnsureWake(state.transform);
        }

        private MaterialPropertyBlock block;
        private static Gradient Gradient(Color oldColor, Color newColor)
        {
            var g = new Gradient();
            g.SetKeys(new[] { new GradientColorKey(oldColor, 0), new GradientColorKey(newColor, 1) },
                new[] { new GradientAlphaKey(0, 0), new GradientAlphaKey(.55f, 1) });
            return g;
        }
        private void EnsureWake(Transform vessel)
        {
            if (wakes.TryGetValue(vessel, out ParticleSystem existing))
            {
                Vector3 previous = previousVesselPositions[vessel];
                float speed = Vector3.Distance(vessel.position, previous) / Mathf.Max(Time.deltaTime, .001f);
                var emissionState = existing.emission;
                emissionState.enabled = speed > .15f && vessel.gameObject.activeInHierarchy;
                previousVesselPositions[vessel] = vessel.position;
                return;
            }
            GameObject go = new GameObject("Surface Wake");
            go.transform.SetParent(vessel, false);
            go.transform.localPosition = new Vector3(0, .06f, -1f);
            go.transform.localRotation = Quaternion.Euler(0, 180f, 0);
            var ps = go.AddComponent<ParticleSystem>();
            var main = ps.main;
            main.startLifetime = 1.6f;
            main.startSpeed = .7f;
            main.startSize = .55f;
            main.maxParticles = 40;
            main.startColor = new Color(.8f, .9f, .9f, .24f);
            var emission = ps.emission;
            emission.rateOverTime = 15f;
            var shape = ps.shape;
            shape.shapeType = ParticleSystemShapeType.Cone;
            shape.angle = 16f;
            var renderer = ps.GetComponent<ParticleSystemRenderer>();
            renderer.sharedMaterial = wakeMaterial;
            renderer.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
            wakes.Add(vessel, ps);
            previousVesselPositions.Add(vessel, vessel.position);
            emission.enabled = false;
        }
        private void OnDestroy()
        {
            foreach (var item in shadows.Values) if (item) Destroy(item);
            if (shadowMaterial) Destroy(shadowMaterial);
            if (trailMaterial) Destroy(trailMaterial);
            if (wakeMaterial) Destroy(wakeMaterial);
            if (softDisc) Destroy(softDisc);
        }
    }
}
