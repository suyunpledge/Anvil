# <img src="src/renderer/anvil.png" width="32" alt=""> Alcor

**好上手的本地代码编辑器**：VSCode 官方开源编辑器内核（Monaco）+ 全中文自研界面 + Anvil 本地模型编码代理。

不使用 VSCode 自家工作台界面——从标题栏到状态栏全部自研，为「第一次写代码的人」设计。

## Windows 安装

双击 `Alcor-Setup-<版本>-win-x64.exe` 即可安装到当前用户。右键代码文件，选择「打开方式 → Alcor」。已打开的窗口会在新标签页接收文件。要设为默认编辑器，在 Windows 选择器中选择「始终」。

安装包内含 Electron 45.7.0 和七种语言的 Windows x64 工具链。安装后可以离线编译、运行和调试，无需手动配置系统 PATH。AI 聊天继续使用本机 Ollama 和已有模型。应用不会下载模型权重。第三方项目依赖仍由项目管理。

| 语言 | 随安装包提供 |
|---|---|
| C / C++ | WinLibs GCC、G++ 16.2.0，GDB 18.1，ccache 4.14.4 |
| Python | CPython 3.15.3，pip 和 venv。优先使用当前项目的 `.venv` 或 `venv` |
| Java / Kotlin | Eclipse Temurin JDK 27.0.1.1+4，Kotlin 2.5.0，支持 `.kt` 和 `.kts` |
| JavaScript / TypeScript | Node.js 26.15.0 LTS，npm，TypeScript 7.0.2 原生编译器，tsx 4.23.15 |

F5 运行 TypeScript 使用 tsx。需要完整类型检查时，在内置终端执行 `tsc --noEmit`。建议把 Python 依赖装进项目虚拟环境，这样升级时可以保留。

## 为什么好上手

| 痛点 | Alcor 的答案 |
|---|---|
| 英文界面看不懂 | 全中文界面，零配置 |
| 找不到运行按钮 | 工具栏正中 **▶ 运行** 大按钮，或直接按 **F5** |
| 导入程序太麻烦 | **把文件或文件夹直接拖进窗口**即可（或「打开文件」），导入即可运行 |
| 没装编译器跑不了 | 安装版优先使用自带工具，组件缺失时按需查找本机工具 |
| 编译报错看不懂 | 错误行变成**可点击链接**，点了直接跳到出错的那一行 |
| 程序要输入没地方输 | 输出面板自带输入框，scanf / input 直接用 |
| 想敲命令行 | 自带**终端面板**（Ctrl+` 或底部「终端」Tab），gcc / dir / a.exe 直接敲 |

支持运行 **C、C++、Python、Java、Kotlin、JavaScript、TypeScript**，编辑另支持常见语言高亮。

## C/C++ 运行与调试

普通运行采用 C17 或 C++17 和 `-O1`。安装版复用预编译的控制台组件。C 默认直接编译，C++ 默认使用 ccache，按预处理结果识别新增、修改和删除的头文件。对象缓存位于用户数据目录下的 `build/ccache`，容量目标为 128 MB，每次运行重新链接独立的程序。启动 IDE 前设置 `ANVIL_CCACHE=0` 可关闭缓存，设置 `ANVIL_CCACHE=1` 可给打包的 C 和 C++ 都启用缓存。调试保留 `-g -O0` 并直接编译。

从悬浮工具箱或「运行」菜单启动调试。按 F9 切换断点，暂停时按 F10 单步越过、F11 进入函数、Shift+F11 跳出。F5 继续调试，Shift+F5 结束调试。启动调试会展开底部「调试控制台」。程序的标准输出和错误输出显示在这里；在「调试输入」里输入一行并按回车，即可传给本次调试的程序。

暂停后可在右侧「监视表达式」输入变量名或表达式，例如 `r + g`，按回车添加。断点和单步都会刷新当前栈帧的值。离开作用域的表达式显示「不可用」，可以悬停查看原因，或点 × 移除。

拖入文件会打开编辑标签，拖入文件夹会切换项目。两者都会出现在开始页的「最近使用」里。

## 内置 Anvil 本地助手

左侧 AI 聊天面板使用本机 Ollama。选择模型后可以切换「代码」和「Work」两种模式。

- **代码** 选择一个 UTF-8 代码文件，描述需要查询或修改的位置。助手可以读取、搜索并提出替换；预览会显示文件名、行号、原文和新文本。点击「应用修改」写入，可撤销。
- **Work** 点击「授权目录」后可以跨子文件夹按名称、扩展名或类别查找和整理。试试“找出采购目录及其子目录中的 PDF”或“把采购目录里的 PDF 移到「归档/采购」”。预览逐项显示相对于授权根目录的来源和目标；确认整批移动后，点一次「撤销上次整理」即可恢复原位置。
- **恢复文件** 在同一个目录点「撤销上次整理」。重新打开 IDE 后可重新授权目录继续撤销。若同名文件已存在、文件内容已变化或编辑器正在打开该文件，先处理提示中的冲突。整理中断后若仍显示旧预览，点击「放弃」关闭预览，再点击「撤销上次整理」。

Work 在授权目录树内扫描最多 40000 个条目。每次查找显示匹配总数和前 120 条路径，每批最多移动 120 个普通文件。目标可以是已有或新建的多级子目录；预览会标出磁盘已有的同名文件，以及批内重复的目标。目标原名可用时，批内第一项默认保留原名；其余冲突项默认跳过。在预览的「应用到所有同名冲突」中选择「全部跳过」或「全部自动重命名」，也可以再单独调整某一项。无冲突文件仍按原计划移动。预览会显示实际编号，例如 `合同 (2).pdf`。确认后继续移动其他文件，一次撤销会恢复本批实际移动的全部文件。撤销会清理本批新建且仍为空的目录。目录需要支持硬链接（例如 NTFS），支持二进制文件。切换模式或解除授权会清除当前会话的文件权限。

## 开发与构建

```powershell
npm install        # 首次
npm run dev        # 开发模式（热更新）
npm run build      # 产出 out/（主进程 + 预加载 + 渲染层）
npm run typecheck  # TS 类型检查
npm run bench:work -- glm4:9b   # 用临时目录实测整理与撤销
npm run bench:chat -- glm4:9b   # 代码工具实测
```

构建工具使用 Electron 45、electron-vite 2、TypeScript 7、Monaco Editor 0.52 和 xterm.js 5。IDE 源码检查与内置终端均使用 TypeScript 7.0.2 的原生编译器。

## 构建 Windows 安装包

在 Windows x64 上使用 Node.js 24 或 26、npm、系统自带的 tar 和 curl。在独立的源码目录运行 `npm ci`，然后运行 `npm run installer`。如果当前 `node_modules` 联接到另一个项目，请用不含该联接的源码副本构建，避免重装共享依赖。产物在 `dist/<版本>/Alcor-Setup-<版本>-win-x64.exe`，默认只安装到当前用户。既有应用 ID、最近文件存储路径和「打开方式」注册项沿用原设置。

- `npm run runtime:fetch` 按 [工具链清单](packaging/toolchains.lock.json) 下载正式版，校验 SHA-256 或 SHA-512。安装器自带解压后的工具，用户安装时无需联网。
- Windows 工具链沿用 GCC 的启动和结束文件顺序，为内置的 `default-manifest.o` 生成支持空格路径的 `specs`。打包时会从带空格的目录分别用 GCC 和 G++ 链接测试程序，缺少 Windows 清单时停止打包。更新 WinLibs 版本后要复核 [GCC 驱动规则](https://gcc.gnu.org/onlinedocs/gccint/Spec-Files.html) 和布局文件。
- 默认缓存目录为 `%LOCALAPPDATA%\AnvilIDE\toolchain-cache`。可通过 `ANVIL_RUNTIME_CACHE` 指定构建缓存。设置 `ANVIL_OFFLINE=1` 后，工具链准备阶段遇到缺少的缓存会停止。离线构建还需事先准备 npm 依赖及 electron-builder 的 NSIS 缓存。
- 资源紧张时可设置 `ELECTRON_BUILDER_COMPRESSION_LEVEL=1` 和 `GOMAXPROCS=1`。生产构建会逐个打包 Monaco 的 5 个后台模块。调试开发仍由 Vite 管理。
- 在 PowerShell 中运行下面的命令可验证安装目录里的七种语言、调试器与终端。测试会隔离 PATH，并使用临时项目。

```powershell
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$env:ANVIL_TEST_RESOURCES = (Resolve-Path "dist/$version/win-unpacked/resources").Path
node --test --test-concurrency=1 tests/toolchain-live.test.cjs
```

如需测量 C/C++ 的重复运行时间，沿用上面的 `ANVIL_TEST_RESOURCES`。以下测试交替开启和关闭缓存，分别记录 6 次编译到程序退出的时间，并给出后 5 次的中位数。第一次编译包含缓存准备开销。可将 `cpp` 改为 `c` 测量 C 程序，或改为 `stl` 测量使用多种标准库容器的 C++ 程序。运行波动受磁盘、系统负载和安全扫描影响。

```powershell
$env:ANVIL_BENCH_NATIVE = "1"
$env:ANVIL_BENCH_SAMPLE = "cpp"
node --test --test-concurrency=1 --test-name-pattern "native cache benchmark" tests/toolchain-live.test.cjs
$env:ANVIL_BENCH_NATIVE = $null
$env:ANVIL_BENCH_SAMPLE = $null
```

如需验证最终交付的安装包，可在构建机上直接解出本地生成的 NSIS 文件。校验程序逐文件比较交付内容与 `win-unpacked` 的相对路径、大小及 SHA-256，并核对工具链清单。目标目录必须尚不存在，至少预留 2 GiB 空间。脚本保留解包目录供实测使用，不执行安装程序。

```powershell
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$testApp = Join-Path $env:TEMP ("Alcor " + [guid]::NewGuid())
node tests/installer-payload.cjs "dist/$version" $testApp
if ($LASTEXITCODE -ne 0) { throw "安装包校验失败" }
$env:ANVIL_TEST_RESOURCES = Join-Path $testApp "resources"
node --test --test-concurrency=1 tests/toolchain-live.test.cjs
```

磁盘空间紧张时，可运行 `node tests/installer-payload.cjs "dist/$version" --stream`。该命令逐个校对安装包中的文件，不另外写出一份解包目录。验证通过后继续使用 `win-unpacked/resources` 做实测。

安装目录中的 `resources/runtime/sources.json` 记录各个环境的来源和校验值。`toolchains.json` 记录构建时实测的版本与关键文件大小。升级工具链时同步核对 [文件布局](src/shared/runtime-layout.json) 和三方许可证。

## 目录结构

```
src/
  main/            # Electron 主进程
    index.ts       #   窗口与 IPC 注册
    term-host.ts   #   终端会话宿主（cmd.exe 管道）
    fs-service.ts  #   文件树 / 读写（GBK 兜底解码）
    runner.ts      #   编译器探测 / 一键编译运行 / 流式输出
    anvil-host.ts  #   Anvil 后端宿主（健康检查/拉起/API 代理/SSE 转发）
    settings.ts    #   设置持久化（最近文件夹等）
  preload/         # 上下文隔离桥（window.ide）
  renderer/        # 自研界面（非 VSCode 工作台）
    index.html     #   布局骨架
    src/ui.css     #   全部样式
    src/editor.ts  #   Monaco + 多标签 + 脏标记
    src/explorer.ts#   文件树
    src/runpanel.ts#   运行按钮 + 输出面板 + 报错跳行
    src/terminal.ts # 自带终端（cmd 会话 / xterm 渲染 / 历史）
    src/anvilpanel.ts # 本地聊天与 Work 文件整理
  shared/types.ts  # IPC 契约类型
```

## 安全与边界

- 渲染层 `contextIsolation` 开启、`nodeIntegration` 关闭，全部系统能力走 preload 白名单桥
- 外部链接交给系统浏览器打开；编辑器内容不外发
- Anvil 后端默认 `127.0.0.1:8099`，令牌从 `.runtime/service-token` 读取，仅在本地进程间使用
- 运行产物（.exe）放在源码旁的 `.anvilide/` 隐藏目录，不污染你的文件夹

## 路线图

- [ ] xterm 终端面板（交互式程序更完整的 VT 支持）
- [ ] clangd 语言服务（跳转定义 / 悬停提示）
- [x] 断点调试（GDB/MI）
- [x] Windows 一键安装包（electron-builder）
- [ ] Anvil 视觉工单（visual_tasks）
