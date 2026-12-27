## Codex Fingerprint 桌面版

应用自带运行环境、字体和 Dubias SDK，无需安装 Node.js、npm、Python 或 Git。请在本页的 **Assets** 中选择对应系统的安装包。

| 电脑 | 下载文件 | 打开方式 |
| --- | --- | --- |
| Windows x64 | `windows-x64-setup.exe` | 双击，为当前用户安装 |
| macOS，Apple 芯片 | `macos-arm64.dmg` | 打开磁盘映像，将应用拖到「应用程序」 |
| macOS，Intel | `macos-x64.dmg` | 打开磁盘映像，将应用拖到「应用程序」 |
| Linux x86-64 | `linux-x86_64.AppImage` | 在文件属性里允许作为程序执行，然后双击 |
| Debian / Ubuntu x86-64 | `linux-amd64.deb` | 用系统软件安装器打开 |

**首次使用**　打开「本机环境」查看连接状态。读取会话和在线核验需要本机已配置的 [Codex](https://developers.openai.com/codex/cli/)，采样会消耗模型额度。只做本地比对可以在「指纹仓库」导入可信基线，再到「离线比对」选择本地基线。公共指纹库首次使用需要联网获取数据。

**安装提示**　Windows 安装包未做发行商签名。macOS 应用使用本地临时签名，未经 Apple 公证，系统可能提示或阻止打开。请从本仓库下载并核对 `SHA256SUMS.txt`。若 Linux 缺少 AppImage 所需的 FUSE 运行库，Debian 或 Ubuntu 用户可改用 `.deb` 包。

[使用说明和本机数据范围](https://github.com/asdzza/Codex-fingerprint-check#第一次使用)
