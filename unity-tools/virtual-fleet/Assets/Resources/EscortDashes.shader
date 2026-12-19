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
            struct Vertex { float4 pos : POSITION; fixed4 color : COLOR; };
            struct Output { float4 pos : SV_POSITION; fixed4 color : COLOR; };
            Output vert(Vertex v) {
                Output o;
                o.pos = UnityObjectToClipPos(v.pos);
                o.color = v.color;
                return o;
            }
            fixed4 frag(Output i) : SV_Target { return i.color; }
            ENDCG
        }
    }
}
