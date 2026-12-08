from pathlib import Path
root=Path(r'F:\UVA_USV\UAV_USV_Unity_VirtualFleet')
p=root/'Assets/Scripts/UavUsv/SimulationBootstrap.cs'
s=p.read_text(encoding='utf-8')
needle='                material.SetFloat("_WaveAmplitude", 0f);'
assert s.count(needle)==1
s=s.replace(needle,needle+'\n                material.SetFloat("_GridStrength", 0f);')
p.write_text(s,encoding='utf-8')
p=root/'Assets/Scripts/UavUsv/SeaAirVisualEffects.cs'
s=p.read_text(encoding='utf-8-sig')
s=s.replace('private readonly Dictionary<Transform, ParticleSystem> wakes = new Dictionary<Transform, ParticleSystem>();','private readonly Dictionary<Transform, ParticleSystem> wakes = new Dictionary<Transform, ParticleSystem>();\n        private readonly Dictionary<Transform, Vector3> previousVesselPositions = new Dictionary<Transform, Vector3>();')
s=s.replace('if (wakes.ContainsKey(vessel)) return;', '''if (wakes.TryGetValue(vessel, out ParticleSystem existing))
            {
                Vector3 previous = previousVesselPositions[vessel];
                float speed = Vector3.Distance(vessel.position, previous) / Mathf.Max(Time.deltaTime, .001f);
                var emissionState = existing.emission;
                emissionState.enabled = speed > .15f && vessel.gameObject.activeInHierarchy;
                previousVesselPositions[vessel] = vessel.position;
                return;
            }''')
s=s.replace('wakes.Add(vessel, ps);','wakes.Add(vessel, ps);\n            previousVesselPositions.Add(vessel, vessel.position);\n            emission.enabled = false;')
p.write_text(s,encoding='utf-8')
