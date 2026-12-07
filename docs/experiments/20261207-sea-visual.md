# 海面视觉实验归档

本次归档当前工作区的海面视觉预览、实验源码和 WebGL 构建文件。

## 实验文件

- [海空视觉设计](../preview/sea-air-visual-design.md)与[交互预览](../preview/sea-air-visual-demo.html)。
- [海面网格设计](../preview/sea-grid-wave-design.md)与[交互预览](../preview/sea-grid-wave-preview.html)。
- [海面空间原型](../../unity-tools/Assets/Scripts/UavUsv/PlatformTools/SeaSpatialPrototype.cs)与[网格着色器](../../unity-tools/Assets/Shaders/SeaGridPrototype.shader)。
- [视觉效果源码](../../unity-tools/virtual-fleet/Assets/Scripts/UavUsv/SeaAirVisualEffects.cs)，从本机完整 Unity 工程归档，包含静止船体停止生成尾浪的处理。
- [实验应用脚本](../../output/apply-sea-visual.py)与[实验后处理脚本](../../output/finalize-sea-visual.py)。脚本包含本机完整 Unity 工程路径，异机使用需调整。

当前网页引用的 WebGL 构建位于 `frontend/public/unity-virtual-fleet/Build`，网页缓存版本标记为 `20261207-sea-visual`。完整 Unity 工程由本机独立目录维护，上述文件记录本次实验涉及的源文件及应用方式。

## 已有构建记录

检查本机 `output/sea-unity-compile.log` 和 `output/unity-webgl-rebuild.log`，两份日志均以 `Application will terminate with return code 0` 结束。此次上传保存当前源码和构建产物，构建退出状态属于已有日志记录。

设计预览属于示意页面。Unity 编译及 WebGL 构建完成的记录尚不足以给出运行帧率或完整视觉验收结论。性能对照需依设计文档所列项目进一步测量。
