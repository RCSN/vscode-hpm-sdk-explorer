# HPM SDK Explorer

[简体中文](https://github.com/RCSN/vscode-hpm-sdk-explorer/blob/main/README.md#readme-zh) | **English**

[GitHub](https://github.com/RCSN/vscode-hpm-sdk-explorer) | [Issues](https://github.com/RCSN/vscode-hpm-sdk-explorer/issues) | [Releases](https://github.com/RCSN/vscode-hpm-sdk-explorer/releases)

<a id="readme-en"></a>

## English

HPM SDK Explorer is a VS Code extension for the [HPMicro HPM SDK](https://github.com/hpmicro/hpm_sdk). Select examples, boards, memory modes and debug interfaces through a graphical interface instead of editing CMake and debug settings by hand.

### Features

- Search, favorite and switch SDK examples; hide examples explicitly unsupported by the selected board.
- Select the example, board, `HPM_BUILD_TYPE` and Debug/Release from the status bar.
- Detect SDK environment packages and configure GCC, ZCC or Andes toolchains and build tools.
- Share one `build` directory under the selected SDK, with incremental builds for unchanged configurations.
- Update device information, OpenOCD scripts, SVD, ELF and GDB paths from board metadata.
- Use J-Link, CMSIS-DAP, FT2232, nds_aice_micro or custom debug interfaces.
- Switch the entire extension between English and Simplified Chinese, following the VS Code display language by default.

### Required extensions

Use **VS Code 1.88 or later** and install the extensions needed for your workflow:

| Extension | Extension ID | Requirement | Purpose |
| --- | --- | --- | --- |
| [CMake Tools](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cmake-tools) | `ms-vscode.cmake-tools` | **Required to configure and build** | Runs CMake configuration, selects the build type and builds the project |
| [Cortex-Debug](https://marketplace.visualstudio.com/items?itemName=marus25.cortex-debug) | `marus25.cortex-debug` | **Required to use the generated debug profiles** | Provides the `cortex-debug` debug type and connects to GDB and probe servers |
| [C/C++](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cpptools) | `ms-vscode.cpptools` | Optional | Provides C/C++ code completion, navigation and editing features |

These extensions are not installed automatically as a bundle. Search for their extension IDs in the Extensions view and install them. The environment and debug configuration pages also offer installation buttons when CMake Tools or Cortex-Debug is missing; you need to click those buttons.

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

### Install and get started

1. Open the VS Code Extensions view (`Ctrl+Shift+X`), search for **HPM SDK Explorer** and install it.
2. Install the required extensions above. On Windows, download and extract the complete `sdk_env` package described above; on other platforms, prepare the SDK and tools for that platform.
3. Use **File → Open Folder** to open **`hpm_sdk`** inside the package as your workspace, trust it and select the **HPM SDK Explorer** activity bar icon.
4. Wait for automatic environment detection, selection and validation. Valid settings are saved automatically. Open **HPM_SDK Environment** only if multiple candidates or missing items need your attention.
5. Once the environment is ready, select a board, example, memory mode and Debug/Release, then click **Configure and Build**.

A Marketplace installation is ready to use without downloading the source or building an extension package. See **Source development** below if you want to work on the extension itself.

### SDK environment

The extension itself does not bundle the SDK, compiler or build tools. On Windows, the complete `sdk_env` package above provides the SDK and matching tools, so you normally do not need to install each component separately. Detection first looks in `toolchains` and `tools` under one `sdk_env*` package, then checks existing settings, the build cache and PATH for missing tools.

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

All seven fields must pass validation before saving; incomplete or invalid settings are not partially written. The current version requires the OpenOCD environment field even when using J-Link. Specify a J-Link server executable and GDB in the advanced debug settings when needed.

Fields you change manually are remembered across detection and restarts. Selecting another environment package refreshes its tool paths while keeping the selected SDK. Automatic environment detection and saving do not configure/build the project or start a debug session.

If PyYAML is missing, install it using **the same Python interpreter selected in the environment page**:

```text
python -m pip install PyYAML
```

### Examples and builds

Search examples, filter by category and save favorites in the sidebar, or click the current example in the status bar for quick selection. Example names and paths remain unchanged. Duplicate names include context such as `SPI/DMA/master`; long status labels are shortened, with the full path available on hover.

Changing the board applies the current SDK's board capability checks. Explicitly unsupported examples are hidden by default; enable **Show Unsupported Examples** to inspect the reason. Examples with unknown dependencies or failed checks remain visible as unchecked.

- **Sidebar selections** are staged until you click **Apply Selection**, **Configure Only** or **Configure and Build**.
- **Status bar selections** synchronize with CMake Tools and configure the project automatically; you can then use the native CMake Tools build button.
- **Apply Selection** updates settings; **Configure Only** runs CMake; **Configure and Build** configures and builds.

All examples use:

```text
<SDK>/build/
<SDK>/build/output/<APP_NAME>.elf
```

When `APP_NAME` is not specified, it is usually `demo`. Changing the example, board or a build-affecting setting cleans the old `SDK/build` directory before configuration. Unchanged configurations keep incremental build output. Use this directory only for reproducible build artifacts.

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
| `hpmExplorer.sdkPath` | SDK to use; it may be outside the current workspace directory |
| `hpmExplorer.sampleRoots` | Example scan roots; defaults to `samples` and `unit_test` and supports additional directories |
| `hpmExplorer.boardSearchPaths` | Additional board roots containing `<root>/<board>/<board>.yaml` |
| `hpmExplorer.pythonPath` | Python used by SDK board checks |
| `hpmExplorer.openocdPath` | OpenOCD executable used for debugging |

Only applications directly calling `find_package(hpm-sdk ...)` are included. Examples without `app.yaml` can also be discovered. Custom boards take precedence over SDK boards with the same name.

### Workspace settings and restoration

Saving the environment or applying a selection writes the required CMake/SDK settings to the workspace's `.vscode/settings.json`, after backing up the original configuration. SDK environment variables are shared by CMake configuration and builds; system environment variables are not changed.

- CMake settings backup: `.vscode/hpm-explorer.settings-backup.json`.
- Debug configuration backup: `.vscode/hpm-explorer.launch-backup.<time>.<id>.jsonc`.
- Use **Restore Original CMake Settings** under **Build Directory and Tools** or in the Command Palette to restore extension-managed settings.

In a multi-root workspace, select the SDK folder; project settings are scoped to that folder, while window-level CMake Tools options use workspace scope. Workspaces must be trusted. Virtual workspaces are not supported. Windows desktop VS Code is the primary validation environment.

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

The current packaging script requires Windows PowerShell. Marketplace users do not need to run these development commands.

### Feedback and license

Report problems through [GitHub Issues](https://github.com/RCSN/vscode-hpm-sdk-explorer/issues), or submit a [pull request](https://github.com/RCSN/vscode-hpm-sdk-explorer/pulls). Include your VS Code, extension and SDK versions, board, toolchain type, reproduction steps and relevant output when reporting a problem.

This project uses the **MIT License**. The complete license is in `LICENSE` at the source root.
