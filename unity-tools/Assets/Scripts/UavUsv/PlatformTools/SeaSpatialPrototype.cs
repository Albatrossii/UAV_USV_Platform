using System.Collections;
using UnityEngine;

namespace UavUsv.PlatformTools
{
    // Opt-in prototype: assign the actual sea renderer in the Inspector.
    public sealed class SeaSpatialPrototype : MonoBehaviour
    {
        public bool enablePrototype;
        public Renderer seaRenderer;
        public Transform prototypeUav;
        public float seaLevelY;
        public float anchorSize = 2f;

        private Material originalSeaMaterial;
        private Material prototypeSeaMaterial;
        private Material indicatorMaterial;
        private LineRenderer dropLine;
        private LineRenderer crosshair;
        private Transform anchor;

        private IEnumerator Start()
        {
            if (!enablePrototype) yield break;
            while (!prototypeUav)
            {
                GameObject candidate = GameObject.Find("uav_01");
                if (candidate) prototypeUav = candidate.transform;
                yield return null;
            }
            Shader seaShader = Shader.Find("UavUsv/SeaGridPrototype");
            if (seaRenderer && seaShader)
            {
                originalSeaMaterial = seaRenderer.sharedMaterial;
                prototypeSeaMaterial = new Material(seaShader);
                seaRenderer.sharedMaterial = prototypeSeaMaterial;
            }
            Shader lineShader = Shader.Find("Sprites/Default");
            if (!lineShader) yield break;
            indicatorMaterial = new Material(lineShader);
            dropLine = MakeLine("Altitude Drop Line", 2, 0.06f);
            crosshair = MakeLine("Sea Anchor Crosshair", 5, 0.05f);
            anchor = new GameObject("Sea Anchor").transform;
        }

        private LineRenderer MakeLine(string objectName, int count, float width)
        {
            GameObject child = new GameObject(objectName);
            child.transform.SetParent(transform, false);
            LineRenderer line = child.AddComponent<LineRenderer>();
            line.useWorldSpace = true;
            line.positionCount = count;
            line.startWidth = line.endWidth = width;
            line.material = indicatorMaterial;
            line.startColor = new Color(0.30f, 0.93f, 0.92f, 0.35f);
            line.endColor = new Color(0.30f, 0.93f, 0.92f, 0.65f);
            line.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
            line.receiveShadows = false;
            return line;
        }

        private void LateUpdate()
        {
            if (!prototypeUav || !dropLine || !crosshair) return;
            Vector3 position = prototypeUav.position;
            Vector3 seaPoint = new Vector3(position.x, seaLevelY + 0.08f, position.z);
            bool visible = position.y > seaLevelY + 0.5f;
            dropLine.enabled = crosshair.enabled = visible;
            if (!visible) return;
            dropLine.SetPosition(0, position);
            dropLine.SetPosition(1, seaPoint);
            anchor.position = seaPoint;
            float r = Mathf.Max(0.1f, anchorSize * 0.5f);
            crosshair.SetPosition(0, seaPoint + Vector3.left * r);
            crosshair.SetPosition(1, seaPoint + Vector3.right * r);
            crosshair.SetPosition(2, seaPoint);
            crosshair.SetPosition(3, seaPoint + Vector3.back * r);
            crosshair.SetPosition(4, seaPoint + Vector3.forward * r);
        }

        private void OnDestroy()
        {
            if (seaRenderer && prototypeSeaMaterial && seaRenderer.sharedMaterial == prototypeSeaMaterial)
                seaRenderer.sharedMaterial = originalSeaMaterial;
            if (prototypeSeaMaterial) Destroy(prototypeSeaMaterial);
            if (indicatorMaterial) Destroy(indicatorMaterial);
        }
    }
}
