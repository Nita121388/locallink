using System.Reflection;

// 版本号唯一口径（2026-12-09）：与 AgentCore.AgentVersion 保持一致，改一处必须改两处。
//
// 为什么写进程序集元数据：两个设备网可能下发不同版本的安装包，而一台机器只会有一份 exe。
// 安装脚本先读 (Get-Item exe).VersionInfo.FileVersion 比较，**只升不降**——
// 高版本为准，旧包不会把新版本覆盖回去。
[assembly: AssemblyVersion("0.1.0.0")]
[assembly: AssemblyFileVersion("0.1.0.0")]
[assembly: AssemblyTitle("AnyDoorAgent")]
[assembly: AssemblyProduct("AnyDoor (LocalLink)")]
[assembly: AssemblyDescription("AnyDoor 被控端：一个进程可同时加入多个设备网（profiles）")]
