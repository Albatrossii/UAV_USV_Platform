Shader "UavUsv/EscortDashes"
{
    SubShader
    {
        Pass
        {
            Blend SrcAlpha OneMinusSrcAlpha
            ZWrite Off ZTest LEqual Cull Off
            CGPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "UnityCG.cginc"
            struct Vertex { float4 pos : POSITION; fixed4 color : COLOR; float2 stroke : TEXCOORD0; };
            struct Output { float4 pos : SV_POSITION; fixed4 color : COLOR; float2 edge : TEXCOORD0; };
            Output vert(Vertex v) {
                Output o;
                o.pos = UnityObjectToClipPos(v.pos);
                o.color = v.color;
                o.edge = float2(0, 1);
                if (v.stroke.y != 0) {
                    float s, c;
                    sincos(v.stroke.x, s, c);
                    float4 t = mul(UNITY_MATRIX_VP, float4(-s, 0, c, 0));
                    float2 axis = (t.xy * o.pos.w - o.pos.xy * t.w) * _ScreenParams.xy;
                    float2 normal = float2(-axis.y, axis.x) * rsqrt(max(dot(axis,axis), 1e-8));
                    o.pos.xy += normal * (2 * v.stroke.y * o.pos.w) / _ScreenParams.xy;
                    o.edge = float2(v.stroke.y, abs(v.stroke.y));
                }
                return o;
            }
            fixed4 frag(Output i) : SV_Target {
                return fixed4(i.color.rgb, i.color.a * saturate(i.edge.y - abs(i.edge.x)));
            }
            ENDCG
        }
    }
}
