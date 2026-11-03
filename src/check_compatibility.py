"""Batch the SDK's own board check without configuring or compiling projects."""

import contextlib
import functools
import importlib
import io
import json
import os
import runpy
import sys

sys.dont_write_bytecode = True


def main():
    request = json.load(sys.stdin)
    sdk = os.path.realpath(request["sdkRoot"])
    board_yaml = request["boardYaml"]
    os.environ["HPM_SDK_BASE"] = sdk
    scripts = os.path.join(sdk, "scripts")
    sys.path.insert(0, scripts)
    board_info = importlib.import_module("get_board_info")
    app_info = importlib.import_module("get_app_info")
    capability = importlib.import_module("check_board_cap")
    targets = importlib.import_module("check_excluded_targets")
    # Only memoize read-only SDK data for this single board scan.
    for name in ("get_info", "get_soc_series_name", "get_soc_ip_list"):
        setattr(board_info, name, functools.lru_cache(maxsize=None)(getattr(board_info, name)))
    board_cap = board_info.get_info(board_yaml, board_info.BOARD_INFO_FEATURE_KEY)
    board_excluded = board_info.get_info(board_yaml, board_info.BOARD_INFO_EXCLUDED_SAMPLES_KEY)
    soc = board_info.get_info(board_yaml, board_info.BOARD_INFO_SOC_KEY)
    capability.board_cap = board_cap
    explicit_exclusions = {item.replace("\\", "/").lower() for item in str(board_excluded).split(board_info.BOARD_FEATURE_DELIM)}
    results = {}
    for sample in request["samples"]:
        metadata = sample.get("metadata")
        if not metadata or not os.path.isfile(metadata):
            results[sample["id"]] = {"status": "unrestricted", "reason": "无板卡依赖声明", "excludedTargets": []}
            continue
        result = {"status": "unknown", "reason": "未完成 SDK 板卡检查", "excludedTargets": []}
        capture = io.StringIO()
        try:
            with contextlib.redirect_stdout(capture), contextlib.redirect_stderr(capture):
                result["excludedTargets"] = targets.get_excluded_targets(metadata)
                original_args = sys.argv
                try:
                    sys.argv = [os.path.join(scripts, "check_board_cap.py"), board_yaml, metadata]
                    code = 0
                    try:
                        runpy.run_path(sys.argv[0], run_name="__main__")
                    except SystemExit as exit_result:
                        code = exit_result.code or 0
                finally:
                    sys.argv = original_args
                if code == 0:
                    result.update(status="supported", reason="SDK 板卡检查通过")
                elif code == 1:
                    result.update(status="unsupported", reason="SDK 判定当前板卡不支持此示例")
                    app_dir = os.path.dirname(os.path.realpath(metadata))
                    if capability.is_sdk_sample(sdk, app_dir) and os.path.relpath(app_dir, sdk) in board_excluded:
                        result["reason"] = "板卡 excluded_samples 明确排除了此示例"
                    else:
                        dependencies = app_info.get_dependencies(app_info.parse_app_yml(metadata)) or []
                        missing = [item for item in dependencies if not capability.check_ip_dependency(sdk, soc, [item])]
                        if missing:
                            result["reason"] = "缺少依赖：" + "；".join(missing)
                else:
                    result["reason"] = "SDK 检查异常：" + (capture.getvalue().strip()[-400:] or str(code))
                # The SDK script's is_sdk_sample path comparison can miss Windows
                # paths. Honor explicit board exclusions using normalized SDK paths.
                relative_app = os.path.relpath(os.path.dirname(os.path.realpath(metadata)), sdk).replace("\\", "/").lower()
                if relative_app.startswith("samples/") and relative_app in explicit_exclusions:
                    result.update(status="unsupported", reason="板卡 excluded_samples 明确排除了此示例")
        except Exception as error:
            # A broken SDK/tool environment must not falsely hide an application.
            if result["status"] != "unsupported":
                result.update(status="unknown", reason="SDK 检查异常：" + str(error))
        results[sample["id"]] = result
    for result in results.values():
        reason = result["reason"]
        result["reasonKey"] = reason
        result["reasonArgs"] = []
        for prefix in ("缺少依赖：", "SDK 检查异常："):
            if reason.startswith(prefix):
                result["reasonKey"] = prefix + "{0}"
                result["reasonArgs"] = [reason[len(prefix):]]
                break
    json.dump({"results": results}, sys.stdout, ensure_ascii=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        json.dump({"error": str(error)}, sys.stdout, ensure_ascii=True)
        sys.exit(2)
