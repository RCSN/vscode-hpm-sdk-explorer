#!/usr/bin/env python3
"""Build a local VSIX package without network access or Node.js.

Mirrors scripts/package.ps1 so Linux, macOS and Windows produce the same layout.
"""

import argparse
import json
import sys
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parent.parent
ROOT_FILES = [
    "package.json",
    "package.nls.json",
    "package.nls.zh-cn.json",
    "README.md",
    "README.en.md",
    "CHANGELOG.md",
    "LICENSE",
]
CONTENT_TYPES = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="py" ContentType="text/plain" />
  <Default Extension="css" ContentType="text/css" />
  <Default Extension="html" ContentType="text/html" />
  <Default Extension="svg" ContentType="image/svg+xml" />
  <Default Extension="png" ContentType="image/png" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Override PartName="/extension/LICENSE" ContentType="text/plain" />
</Types>
"""


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def build_manifest(package, description):
    return f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="zh-CN" Id="{escape(package['name'])}" Version="{escape(package['version'])}" Publisher="{escape(package['publisher'])}" />
    <DisplayName>{escape(package['displayName'])}</DisplayName>
    <Description xml:space="preserve">{escape(description)}</Description>
    <Tags>HPMicro,CMake,RISC-V</Tags><Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{escape(package['engines']['vscode'])}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
    </Properties>
    <License>extension/LICENSE</License>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />
  </Assets>
</PackageManifest>
"""


def package_files():
    files = list(ROOT_FILES)
    for directory in ("src", "media"):
        for path in sorted((ROOT / directory).rglob("*")):
            if path.is_file():
                files.append(path.relative_to(ROOT).as_posix())
    return files


def main():
    parser = argparse.ArgumentParser(description="Package HPM SDK Explorer as a VSIX file")
    parser.add_argument("--output", default="", help="output directory (defaults to dist/)")
    args = parser.parse_args()
    package = read_json(ROOT / "package.json")
    description = package["description"]
    if description.startswith("%") and description.endswith("%"):
        description = read_json(ROOT / "package.nls.json")[description.strip("%")]
    output_dir = Path(args.output).resolve() if args.output else ROOT / "dist"
    output_dir.mkdir(parents=True, exist_ok=True)
    destination = output_dir / f"{package['name']}-{package['version']}.vsix"
    with zipfile.ZipFile(destination, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("extension.vsixmanifest", build_manifest(package, description))
        archive.writestr("[Content_Types].xml", CONTENT_TYPES)
        for relative in package_files():
            archive.write(ROOT / relative, "extension/" + relative)
    print(destination)
    return 0


if __name__ == "__main__":
    sys.exit(main())
