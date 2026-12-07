Shader "UavUsv/SeaGridPrototype"
{
    Properties
    {
        _BaseColor ("Sea Color", Color) = (0.015, 0.10, 0.15, 1)
        _GridColor ("Grid Color", Color) = (0.165, 0.616, 0.722, 1)
        _GridSize ("Grid Size Metres", Float) = 20
        _GridOpacity ("Grid Opacity", Range(0, 0.2)) = 0.09
        _FadeDistance ("Grid Fade Distance", Float) = 500
    }
    SubShader
    {
        Tags { "RenderType"="Opaque" "Queue"="Geometry" }
        Pass
        {
            CGPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "UnityCG.cginc"
            float4 _BaseColor, _GridColor;
            float _GridSize, _GridOpacity, _FadeDistance;
            struct appdata { float4 vertex : POSITION; };
            struct v2f { float4 pos : SV_POSITION; float3 world : TEXCOORD0; };
            v2f vert(appdata v)
            {
                v2f o;
                o.world = mul(unity_ObjectToWorld, v.vertex).xyz;
                o.pos = UnityObjectToClipPos(v.vertex);
                return o;
            }
            fixed4 frag(v2f i) : SV_Target
            {
                float2 cell = i.world.xz / max(_GridSize, 0.01);
                float2 edge = abs(frac(cell - 0.5) - 0.5);
                float2 width = max(fwidth(cell), 0.0001);
                float line = 1.0 - saturate(min(edge.x / width.x, edge.y / width.y));
                float distanceFade = 1.0 - smoothstep(_FadeDistance * 0.25, _FadeDistance, distance(_WorldSpaceCameraPos, i.world));
                float shimmer = sin(i.world.x * 0.035 + _Time.y * 0.35) * sin(i.world.z * 0.045 - _Time.y * 0.25) * 0.012;
                float3 color = lerp(_BaseColor.rgb + shimmer, _GridColor.rgb, line * _GridOpacity * distanceFade);
                return fixed4(color, 1);
            }
            ENDCG
        }
    }
    Fallback Off
}
