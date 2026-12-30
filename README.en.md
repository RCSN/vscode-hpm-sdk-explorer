# HPM SDK Explorer

[简体中文](https://github.com/RCSN/vscode-hpm-sdk-explorer/blob/main/README.md#readme-zh) | **English**

[GitHub](https://github.com/RCSN/vscode-hpm-sdk-explorer) | [Issues](https://github.com/RCSN/vscode-hpm-sdk-explorer/issues) | [Releases](https://github.com/RCSN/vscode-hpm-sdk-explorer/releases)

<a id="readme-en"></a>

## English

HPM SDK Explorer is a VS Code extension for the [HPMicro HPM SDK](https://github.com/hpmicro/hpm_sdk). Select examples, boards, memory modes and debug interfaces through a graphical interface instead of editing CMake and debug settings by hand.

### Features

- Search, favorite and switch SDK examples; hide examples explicitly unsupported by the selected board.
- Open an existing HPM SDK project outside the SDK workspace, or create a minimal/custom-board project with **New HPM SDK Project**.
- Scan HPM SDK applications in a project workspace and read `BOARD`, `HPM_BUILD_TYPE` and `BOARD_SEARCH_PATH` from the project `CMakeLists.txt`; fixed board/memory values are respected.
- Localize a project into a self-contained copy of the SDK and restore external SDK references later.
- Select the example, board, `HPM_BUILD_TYPE`, Debug/Release and compiler (GCC / ZCC / Andes GCC / Andes LLVM) from the status bar.
- Detect the environment in SDK, project or ordinary workspaces: besides `sdk_env*` packages, scan local disks/mount points for HPM SDK roots (`cmake/application.cmake`), CMake, Ninja, OpenOCD, Python and GCC/ZCC/Andes toolchains; non-SDK workspaces notify whether automatic setup succeeded or the environment is still missing.
- Install missing extension dependencies (CMake Tools, Cortex-Debug) automatically, and download the GCC toolchain, CMake, Ninja and OpenOCD for the current platform into a directory you choose.
- Examples in an SDK workspace share `<SDK>/build`; standalone projects use `<project>/build`, with incremental builds for unchanged configurations.
- Update device information, OpenOCD scripts, SVD, ELF and GDB paths from board metadata; a `<board>.cfg` inside a custom board directory is preferred as the OpenOCD configuration.
- Use J-Link, CMSIS-DAP, FT2232, nds_aice_micro or custom debug interfaces.
- Switch the entire extension between English and Simplified Chinese, following the VS Code display language by default.

### Required extensions

Use **VS Code 1.88 or later** and install the extensions needed for your workflow:

| Extension | Extension ID | Requirement | Purpose |
| --- | --- | --- | --- |
| [CMake Tools](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cmake-tools) | `ms-vscode.cmake-tools` | **Required to configure and build** | Runs CMake configuration, selects the build type and builds the project |
| [Cortex-Debug](https://marketplace.visualstudio.com/items?itemName=marus25.cortex-debug) | `marus25.cortex-debug` | **Required to use the generated debug profiles** | Provides the `cortex-debug` debug type and connects to GDB and probe servers |
| [C/C++](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cpptools) | `ms-vscode.cpptools` | Optional | Provides C/C++ code completion, navigation and editing features |

When CMake Tools or Cortex-Debug is missing, the extension tries to install it from the extension gallery during environment detection; you can also click **Install Extension Dependencies** on the environment page. If automatic installation fails, install it manually from the Extensions view. C/C++ is optional and must be installed separately.

Hardware debugging also requires a RISC-V GDB and an OpenOCD or J-Link server that support your target HPM device. Generated profiles use the `cortex-debug` type; use a debugger extension version compatible with your HPM SDK, board and debug tools.

### Windows development environment

Windows users can obtain the development environment from [HPMicro sdk_env](https://github.com/hpmicro/sdk_env). Download and extract a complete environment package from its [Releases](https://github.com/hpmicro/sdk_env/releases). It already includes the **HPM SDK**, a matching toolchain, and tools such as CMake, Ninja, Python and OpenOCD, so a separate SDK download is not needed.

Keep the extracted directory structure:

```text
sdk_env*/
├── hpm_sdk/       ← Open this folder as the VS Code workspace
├── toolchains/
└── tools/
```

After installing the required extensions above, use **File → Open Folder** in VS Code and select **`hpm_sdk`** inside the environment package (containing `boards`, `samples` and `cmake`). The extension detects and selects tools from that package automatically, then saves the environment once all checks pass. You normally do not need to enter each path manually. If several candidates are found or a tool is missing, follow the environment page prompts to select or complete the required items.

### Linux and macOS environment

Linux and macOS do not have a complete `sdk_env` package, so clone the HPM SDK first and let the extension download the tools:

1. Clone the [HPM SDK](https://github.com/hpmicro/hpm_sdk) and open the `hpm_sdk` folder in VS Code.
2. Open the **HPM_SDK Environment** page and click **Download Missing Tools** (or **Download** on a single row).
3. The prompt shows the default install directory (`~/hpm-sdk-tools/<tool>`); change it to any empty or not-yet-created directory. The tool is downloaded, extracted and validated automatically.
4. Downloadable tools: OpenOCD (`hpmicro/riscv-openocd`), CMake (`Kitware/CMake`) and Ninja (`ninja-build/ninja`), using the official release for your operating system and architecture. The toolchain download follows `HPM_SDK_TOOLCHAIN_VARIANT`: `gcc` uses the HPMicro GCC (`hpmicro/riscv-gnu-toolchain`), while `nds-gcc` and `nds-llvm` use the Andes Development Kit (`andestech/Andes-Development-Kit`, Windows/Linux, extracted with the built-in xz decoder so no external tar or xz tool is needed). `zcc` is fetched from the Terapines public product API to pick the latest installer for your OS (Windows / Linux x64) and is installed unattended with `--no-env` into the directory you choose (default `~/hpm-sdk-tools/zcc`, with Product Manager in a sibling `terapines` directory); an existing ZCC installed through Terapines Installer is reused automatically, and other platforms open the vendor download page.
5. `PYTHON3` uses the system Python 3; install PyYAML as described above (for example `sudo apt install python3-yaml`).

On Linux, USB debug probes may also require OpenOCD udev rules so a regular user can access the debugger.

### Install and get started

1. Open the VS Code Extensions view (`Ctrl+Shift+X`), search for **HPM SDK Explorer** and install it.
2. Install the required extensions above (missing CMake Tools or Cortex-Debug are installed automatically). On Windows, download and extract the complete `sdk_env` package described above; on Linux or macOS, open the SDK and download the tools from the environment page.
3. Use **File → Open Folder** to open **`hpm_sdk`** inside the package, or any HPM SDK project workspace; trust it and select the **HPM SDK Explorer** activity bar icon.
4. Wait for automatic environment detection, selection and validation. Valid settings are saved automatically. Open **HPM_SDK Environment** only if multiple candidates or missing items need your attention.
5. Once the environment is ready, select a board, example, memory mode and Debug/Release, then click **Configure and Build**.
6. If the workspace is neither an SDK nor an HPM SDK project, click **New HPM SDK Project** from the empty state, the ＋ header button, the status bar entry or the environment page and follow the wizard.

A Marketplace installation is ready to use without downloading the source or building an extension package. See **Source development** below if you want to work on the extension itself.

### SDK environment

The extension itself does not bundle the SDK, compiler or build tools. On Windows, the complete `sdk_env` package above provides the SDK and matching tools, so you normally do not need to install each component separately; on Linux and macOS, use **Download** or **Download Missing Tools** on the environment page. Detection first looks in `toolchains` and `tools` under one `sdk_env*` package, then checks existing settings, the build cache and PATH for missing tools.

An external project workspace uses the same environment settings: `HPM_SDK_BASE` may point to an SDK outside the workspace, or you can set `hpmExplorer.sdkPath`; builds use `<project>/build`. The **New HPM SDK Project** button at the top of the environment page creates a project directly as well.

When no `sdk_env*` package exists, automatic detection continues searching the machine:

- SDK: scan the workspace, home directory, common mount points and all disks/root directories (all fixed Windows drive letters; `/`, `/mnt`, `/media`, `/home`, `/opt`, etc. on Linux/macOS) for HPM SDK directories containing `cmake/application.cmake`; project-local `hpm_sdk_localized_*` copies rank after real SDKs.
- Build tools: find CMake, Ninja, OpenOCD and Python (preferring a system Python with PyYAML installed), including executables under `bin`/`local/bin`.
- Toolchains: find GCC, Andes and ZCC installation directories whose `bin/` contains `riscv32-unknown-elf-gcc`, `riscv32-elf-gcc`, `riscv32-elf-clang` or `zcc`; prefer the requested toolchain type and do not misclassify Andes aliases as plain GCC.

Discovered values fill the environment draft and are saved automatically after normal validation; explicitly configured or manually chosen tool and toolchain paths still take precedence and are never overwritten by disk discovery.

| Field | Value |
| --- | --- |
| `HPM_SDK_BASE` | SDK root containing `cmake/application.cmake` |
| `GNURISCV_TOOLCHAIN_PATH` | GCC, ZCC or Andes toolchain root, usually containing `bin` |
| `CMAKE` | CMake executable or its directory |
| `NINJA` | Ninja executable or its directory |
| `OPENOCD` | OpenOCD executable or its directory; required by the current environment validator |
| `PYTHON3` | Python 3 executable or its directory, with PyYAML installed |
| `HPM_SDK_TOOLCHAIN_VARIANT` | `gcc`, `zcc`, `nds-gcc` or `nds-llvm` |

The toolchain type is detected from its compiler and must also be supported by the selected SDK. You can select the toolchain root, its `bin` directory or a compiler executable.

Manually switching `HPM_SDK_TOOLCHAIN_VARIANT` keeps your choice and automatically searches for an installed matching toolchain, checking PATH, siblings of the current toolchain, tool directories beside CMake / Ninja / OpenOCD, and parent workspace / SDK folders; when found, `GNURISCV_TOOLCHAIN_PATH` is switched and saved automatically. Only when no matching toolchain is installed does the page prompt you to download it (click Download on the `GNURISCV_TOOLCHAIN_PATH` row: `zcc` downloads and installs automatically on Windows / Linux x64 and opens the Terapines website elsewhere, while GCC and Andes can be downloaded automatically). Selecting a different toolchain directory (typing, browsing or downloading) still detects the type from its compiler. The Compiler entry in the status bar offers the same switching: click it to choose GCC, ZCC, Andes GCC or Andes LLVM directly.

All seven fields must pass validation before saving; incomplete or invalid settings are not partially written. The current version requires the OpenOCD environment field even when using J-Link. Specify a J-Link server executable and GDB in the advanced debug settings when needed.

Fields you change manually are remembered across detection and restarts. Selecting another environment package refreshes its tool paths while keeping the selected SDK. Automatic environment detection and saving do not configure/build the project or start a debug session.

Ordinary workspaces outside the HPM SDK also attempt automatic environment detection and saving at startup (including scanning all local disks): a successful setup notifies the user and offers to open Environment Configuration, while a missing or invalid environment prompts the user to open it. Changes made on the environment page are validated and saved automatically about one second after typing stops.

If PyYAML is missing, install it using **the same Python interpreter selected in the environment page**:

```text
python -m pip install PyYAML
```

On Linux you can also install the system package (for example `sudo apt install python3-yaml`).

Missing tools (toolchain, CMake, Ninja, OpenOCD) can be downloaded with **Download** on their row, or all at once with **Download Missing Tools**; tools that are already configured and valid do not show a Download button. A prompt asks where to install them; the default is `~/hpm-sdk-tools`, and any empty or not-yet-created directory can be used. The toolchain download follows the selected `HPM_SDK_TOOLCHAIN_VARIANT` (GCC, Andes or ZCC): with `zcc`, the latest Windows / Linux x64 installer is resolved from the Terapines public API and installed automatically (an existing ZCC installation is reused, and other platforms open the Terapines page). Other tools come from the official GitHub releases, and the installed path is filled in and validated automatically.

On Windows, the compilers in the `ast-v5_4_1` Andes toolchain (`nds-gcc` / `nds-llvm`), HPMicro GCC and ZCC only depend on Windows system libraries and need no extra runtime; only `riscv32-elf-gdb-python.exe` needs a separate `python310.dll` (not used by validation or regular builds). If you use an older Andes toolchain and validation/build reports missing `cygwin1.dll` / `cygncursesw-10.dll`, download the matching support package from the same [Andes-Development-Kit releases page](https://github.com/andestech/Andes-Development-Kit/releases), extract it and add its library directory to `PATH`.

On Linux, the prebuilt OpenOCD and other tools link against some system libraries (for example `libhidapi-hidraw.so.0`). When downloading or validating reports `error while loading shared libraries`, the extension tries to fetch the matching Ubuntu/Debian package with the system `apt-get`, puts the `.so` files into the tool's `lib` directory and creates a launcher script (no root privileges needed). If the repair fails, the error message includes a `sudo apt install <package>` hint.

### Examples and builds

Search examples, filter by category and save favorites in the sidebar, or click the current example in the status bar for quick selection. Example names and paths remain unchanged. Duplicate names include context such as `SPI/DMA/master`; long status labels are shortened, with the full path available on hover.

Changing the board applies the current SDK's board capability checks. Explicitly unsupported examples are hidden by default; enable **Show Unsupported Examples** to inspect the reason. Examples with unknown dependencies or failed checks remain visible as unchecked.

- **Sidebar selections** are staged until you click **Apply Selection**, **Configure Only** or **Configure and Build**.
- **Status bar selections** synchronize with CMake Tools and configure the project automatically; you can then use the native CMake Tools build button.
- **Apply Selection** updates settings; **Configure Only** runs CMake; **Configure and Build** configures and builds.

Examples in an SDK workspace use:

```text
<SDK>/build/
<SDK>/build/output/<APP_NAME>.elf
```

When `APP_NAME` is not specified, it is usually `demo`. Changing the example, board or a build-affecting setting cleans the old `SDK/build` directory before configuration. Unchanged configurations keep incremental build output. Use this directory only for reproducible build artifacts.

### Project workspaces (external projects)

When the opened workspace is not an HPM SDK, the extension discovers applications that directly call `find_package(hpm-sdk ...)`: an application at the workspace root takes priority; otherwise subdirectories are scanned while skipping `.git`, configured skip directories and nested SDK roots. The SDK root is resolved from `hpmExplorer.sdkPath`, the CMake environment variable `HPM_SDK_BASE`, the saved environment settings and open workspaces.

- Project mode shows only the current project and hides the SDK example library. The sidebar displays the project path, fixed board/memory values, warnings and localization actions.
- The project `CMakeLists.txt` is parsed for `APP_NAME`, `project()`, unconditional `set(BOARD ...)` and `set(HPM_BUILD_TYPE ...)`: unconditional values lock the corresponding controls, while conditional defaults are not treated as fixed values.
- `BOARD_SEARCH_PATH` in `CMakeLists.txt` (supporting variables such as `${CMAKE_CURRENT_SOURCE_DIR}` and relative paths) is added to board discovery, together with `<project>/boards`; custom boards appear in board selection, and a `<board>.cfg` in the board directory is preferred as the OpenOCD configuration.
- Projects build into `<project>/build` with artifacts under `<project>/build/output/<APP_NAME>.elf`; changing configuration cleans and reconfigures the directory.
- Localization: **Make Project Self-contained** in the main-view configuration area runs the CMake target `localize_sdk`, copying the SDK into the project and switching to the local SDK. After localization the button changes to **Restore External SDK Reference**, which runs `unlocalize_sdk` to restore the `CMakeLists.txt` that references the external SDK. This button is not shown in the status bar. On first localization, CMake Tools automatic kit scanning is disabled and the Unspecified kit is used by default, so CMake selects the compiler toolchain without showing a kit selection prompt.

### Creating HPM SDK projects

Create a project from the ＋ header button, the empty-workspace prompt, the **New HPM SDK Project** status bar entry or the **HPM_SDK Environment** page:

- Minimal example: generates `CMakeLists.txt`, `app.yaml`, `src/main.c`, `README.md` and `.gitignore`, with `APP_NAME` set to the project name.
- Custom-board project: copies a selected SDK board into `boards/<board>/`, updates the board YAML, pin definitions and `<board>.cfg` (when the SDK has a matching OpenOCD configuration), and configures `BOARD_SEARCH_PATH` in `CMakeLists.txt`.
- An empty workspace can receive the project directly at its root; for a non-empty workspace or an existing project, choose a parent directory to create a subdirectory without overwriting existing files. You can optionally save the SDK path to `hpmExplorer.sdkPath`.

Project names must start with a letter or underscore, may contain letters, digits, `_` and `-`, must be at most 64 characters and cannot use Windows reserved names or configured skip directories. After creation the extension refreshes, selects the new project/custom board, syncs the initial CMake settings and activates CMake Tools (using the Unspecified kit by default, so the status bar **Build** button appears without reloading VS Code and the first build does not show a toolchain prompt), then opens `src/main.c`.

### Debug interfaces and configuration

The status bar has two debug controls: **Debug Interface** and **Debug Configuration**. By default, the interface follows `openocd-probe` in the board YAML. A manual selection is remembered. Select **Use the board default interface** to restore automatic selection.

With automatic board following enabled, changing the board updates the device, SoC/board scripts, SVD and the current example's ELF/GDB paths. Expand **Advanced and Custom Settings** to edit speed, serial number, launch/attach behavior, entry point and custom files.

1. Select an interface in the status bar or add a custom interface in **Debug Configuration**.
2. Review the inferred target settings and files, and save any advanced changes.
3. Open VS Code **Run and Debug**, select the matching launch profile and press F5.

Profiles are named for the interface, for example `hpm_jlink_debug`, `hpm_cmsis_dap_debug`, `hpm_ft2232_debug` and `hpm_nds_aice_micro_debug`. **Selecting an interface or saving its configuration does not start debugging or connect to hardware.**

Only extension-owned launch profiles are managed. Existing user debug profiles and comments are preserved, and the original `launch.json` is backed up before saving.

### Display language

New users follow the VS Code display language automatically: Chinese uses Simplified Chinese; other languages use English.

The **EN/中 control appears only at the top of the sidebar**. Click it to switch all extension pages, status items and messages. Your choice is remembered across restarts. Use **HPM SDK: Select Display Language** in the Command Palette to return to **Follow VS Code**.

You can also set `hpmExplorer.language` to `auto`, `en` or `zh-cn`. Native command and settings titles follow the VS Code display language. Other extensions and build tools control their own output language.

The main extension description opens in Chinese. Use its **English** link to jump to the English section. Documentation language is independent of the extension UI language.

### Custom SDKs, examples and boards

| Setting | Purpose |
| --- | --- |
| `hpmExplorer.sdkPath` | SDK to use; it may be outside the current workspace directory and is used by project workspaces and the new-project wizard |
| `hpmExplorer.sampleRoots` | Example scan roots in SDK workspaces; defaults to `samples` and `unit_test` and supports additional directories |
| `hpmExplorer.boardSearchPaths` | Additional board roots containing `<root>/<board>/<board>.yaml` |
| `hpmExplorer.pythonPath` | Python used by SDK board checks |
| `hpmExplorer.openocdPath` | OpenOCD executable used for debugging |

Only applications directly calling `find_package(hpm-sdk ...)` are included. Examples without `app.yaml` can also be discovered. SDK workspaces scan `sampleRoots`; project workspaces discover applications in the workspace. Custom boards take precedence over SDK boards with the same name, and both project `BOARD_SEARCH_PATH` entries and `hpmExplorer.boardSearchPaths` participate in board discovery.

### Workspace settings and restoration

Saving the environment or applying a selection writes the required CMake/SDK settings to the workspace's `.vscode/settings.json`, after backing up the original configuration. SDK environment variables are shared by CMake configuration and builds; system environment variables are not changed.

- CMake settings backup: `.vscode/hpm-explorer.settings-backup.json`.
- Debug configuration backup: `.vscode/hpm-explorer.launch-backup.<time>.<id>.jsonc`.
- Use **Restore Original CMake Settings** under **Build Directory and Tools** or in the Command Palette to restore extension-managed settings.

In a multi-root workspace, select the SDK folder; project settings are scoped to that folder, while window-level CMake Tools options use workspace scope. SDK workspaces build into `<SDK>/build`, while external project workspaces build into `<selected project folder>/build`. Workspaces must be trusted. Virtual workspaces are not supported. Windows and Linux desktop VS Code are supported; on macOS select installed tools or enter their paths manually.

### Source development

Source repository: [RCSN/vscode-hpm-sdk-explorer](https://github.com/RCSN/vscode-hpm-sdk-explorer). Clone it and open the extension root in VS Code. The extension source may be kept outside the SDK.

```text
git clone https://github.com/RCSN/vscode-hpm-sdk-explorer.git
cd vscode-hpm-sdk-explorer
```

There are no npm runtime dependencies, so `npm install` is not required before development. Run unit tests with Node.js 18 or later:

```text
npm test
```

Press **F5** to launch an Extension Development Host and enter your local HPM SDK root when prompted. The development host also needs the extensions and SDK tools listed above.

To create a local package using the repository script:

```text
npm run package
```

Windows uses the PowerShell script; on Linux and macOS run `python3 scripts/package.py` (or `npm run package:py`) to build `dist/*.vsix` offline, then install it with `code --install-extension dist/hpm-sdk-explorer-<version>.vsix`. Marketplace users do not need to run these development commands.

### Feedback and license

Report problems through [GitHub Issues](https://github.com/RCSN/vscode-hpm-sdk-explorer/issues), or submit a [pull request](https://github.com/RCSN/vscode-hpm-sdk-explorer/pulls). Include your VS Code, extension and SDK versions, board, toolchain type, reproduction steps and relevant output when reporting a problem.

This project uses the **MIT License**. The complete license is in `LICENSE` at the source root.
