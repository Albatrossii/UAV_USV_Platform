from pathlib import Path
root=Path(r'F:\UVA_USV\UAV_USV_Unity_VirtualFleet')
backup=Path(r'F:\UAV_USV_Platform1\output\sea-visual-backup-20261207')
for rel in ['Assets/Resources/WindOcean.shader','Assets/Scripts/UavUsv/SimulationBootstrap.cs']:
 p=root/rel; dest=backup/rel; dest.parent.mkdir(parents=True,exist_ok=True); dest.write_bytes(p.read_bytes())
shader=root/'Assets/Resources/WindOcean.shader'
s=shader.read_text(encoding='utf-8-sig')
assert 'float waveHeight;' in s and 'o.Albedo = water;' in s
s=s.replace('        float waveHeight;', '        float waveHeight;\n            float3 worldPos;')
s=s.replace('        float _WaveAmplitude;', '        float _WaveAmplitude;\n        float _GridStrength;\n        float _GridSize;\n        float _GridFadeDistance;')
s=s.replace('        _Smoothness ("Smoothness", Range(0, 1)) = 0.08', '        _Smoothness ("Smoothness", Range(0, 1)) = 0.08\n        _GridStrength ("Perspective Grid", Range(0, 0.12)) = 0.085\n        _GridSize ("Grid Size", Float) = 25\n        _GridFadeDistance ("Grid Fade Distance", Float) = 450')
s=s.replace('            o.Albedo = water;', '''            float2 cell = IN.worldPos.xz / max(_GridSize, 1.0);
            float2 edge = abs(frac(cell - 0.5) - 0.5);
            float2 pixel = max(fwidth(cell), 0.0001);
            float grid = 1.0 - saturate(min(edge.x / pixel.x, edge.y / pixel.y));
            float fade = 1.0 - smoothstep(_GridFadeDistance * 0.3,
                _GridFadeDistance, distance(_WorldSpaceCameraPos, IN.worldPos));
            water = lerp(water, float3(0.165, 0.616, 0.722),
                grid * _GridStrength * fade);
            o.Albedo = water;''')
shader.write_text(s,encoding='utf-8')
boot=root/'Assets/Scripts/UavUsv/SimulationBootstrap.cs'
s=boot.read_text(encoding='utf-8-sig')
needle='            BuildCamera(usvs, uavs, friendly, enemy);'
assert s.count(needle)==1
s=s.replace(needle,needle+'\n            gameObject.AddComponent<SeaAirVisualEffects>().Configure(virtualFleet);')
boot.write_text(s,encoding='utf-8')
print('Backed up and updated shader/bootstrap')
