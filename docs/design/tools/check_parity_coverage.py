"""Check the local MCP interface contract, feature inventory and startup behavior."""

import argparse
import copy
import json
import os
import re
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
TOOL_KEYS = {"name", "description", "inputSchema", "annotations"}
HINTS = {"readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"}
SESSION_TOOLS = {
    "snapshot", "accessibility_tree", "list_windows", "find", "element_info",
    "click", "double_click", "move", "drag", "scroll", "type_text", "keypress",
    "focus", "invoke", "set_value", "activate_window", "screenshot", "wait_for",
    "close_window", "batch", "extract_table", "evidence_bundle",
}
SESSION_SCHEMA = {
    "type": "string", "minLength": 1, "maxLength": 64,
    "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
}
PROFILES = {
    "auto": "full", "plan": "full", "default": "full", "fullPreset": "full",
    "lite": "lite", "litePreset": "lite", "lazy": "lazy", "lazyPreset": "lazy",
    "custom": "custom", "customPreset": "custom",
}
# Stable identifiers can have gaps. New entries need an intentional review.
EXPECTED_IDS = {
    f"{family}-{n:03}"
    for family, indices in {
        "C": [*range(1, 139), *range(149, 189), 190, 191, 192, 193],
        "CFG": [1, 3, *range(5, 9), *range(13, 25), *range(26, 45), 46, 48, 51, 52, 55, 56],
        "ENV": [*range(1, 28), *range(33, 80), *range(87, 93), 94],
    }.items()
    for n in indices
}
TOOL_IDS = [*(f"C-{n:03}" for n in range(1, 26)), "C-026", "C-192", "C-193"]


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, f"duplicate JSON key {key}")
        result[key] = value
    return result


def invalid_literal(value):
    raise ValueError(f"invalid JSON literal {value}")


def decode(text):
    return json.loads(text, object_pairs_hook=unique_keys, parse_constant=invalid_literal)


def check_keys(actual, expected, location):
    missing = sorted(set(expected) - set(actual))
    extra = sorted(set(actual) - set(expected))
    require(not missing and not extra, f"{location}: missing {missing}, unexpected {extra}")


def compare(actual, expected, location):
    if type(actual) is not type(expected):
        raise ValueError(f"{location}: expected {type(expected).__name__}, found {type(actual).__name__}")
    if isinstance(expected, dict):
        check_keys(actual, expected, location)
        for key, value in expected.items():
            compare(actual[key], value, f"{location}.{key}")
    elif isinstance(expected, list):
        require(len(actual) == len(expected), f"{location}: expected {len(expected)} items, found {len(actual)}")
        for index, value in enumerate(expected):
            compare(actual[index], value, f"{location}[{index}]")
    elif actual != expected:
        raise ValueError(f"{location}: expected {expected!r}, found {actual!r}")


def observe():
    # Neither inherited tool settings nor runtime options may affect the sample.
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(("NODE_", "WCU_", "WINDOWS_CU_", "ELECTRON_", "HF_"))}
    result = subprocess.run(
        ["node", str(HERE / "export_stdio_catalogue.mjs")], cwd=ROOT, env=env,
        capture_output=True, encoding="utf-8", timeout=150, check=False,
    )
    require(result.returncode == 0, f"stdio observation failed ({result.returncode}): {result.stderr.strip()}")
    return decode(result.stdout)


SOURCES = ("mcp", "scripts", "extension", "extension-host", "client")
EXTENSIONS = {".mjs", ".js", ".cjs", ".ps1", ".cs", ".py"}
ENV_READS = re.compile(
    r"\b(?:env|environment|childEnv|runtimeEnv)\s*\??\.\s*([A-Z][A-Z0-9_]+)"
    r"|\benv\s*(?:\?\.)?\[\s*['\"]([^'\"]+)['\"]\s*\]"
    r"|\$env:([A-Za-z_]\w*(?:\(x86\))?)|\$\{env:([^}]+)\}"
    r"|\b(?:GetEnvironmentVariable|getenv|envPath|testLimit|setBool|setText|setEnum|setInt)\(\s*['\"]([^'\"]+)['\"]"
    r"|\benviron\s*(?:\.get\(\s*|\[\s*)['\"]([^'\"]+)['\"]"
    r"|(?:^|[,{])\s*((?:WCU_|HF_)[A-Z0-9_]+)\s*:"
)


def environment_reads():
    names = {}
    for folder in SOURCES:
        for f in (ROOT / folder).rglob("*"):
            if not f.is_file() or f.suffix not in EXTENSIONS or "node_modules" in f.parts:
                continue
            require(ROOT in f.resolve().parents, f"source outside project: {f.name}")
            text = f.read_text(encoding="utf-8-sig")
            for match in ENV_READS.finditer(text):
                name = next((part for part in match.groups() if part), match.group())
                if re.fullmatch(r"(?:WCU_[A-Z0-9_]+|HF_\w+|WINDOWS_CU_POWERSHELL)", name):
                    names.setdefault(name, set()).add(f.relative_to(ROOT).as_posix())
    return names


def schema_contract(schema):
    # The property map may itself contain an input named "description".
    result = {key: value for key, value in schema.items() if key != "description"}
    if "properties" in result:
        result["properties"] = {key: schema_contract(field) for key, field in result["properties"].items()}
    if isinstance(result.get("items"), dict):
        result["items"] = schema_contract(result["items"])
    return result

def field_contract(fields):
    return {name: {key: value for key, value in field.items() if key != "description"}
            for name, field in fields.items()}


def check_session(name, schema, where):
    props = schema["properties"]
    allowed = name in SESSION_TOOLS
    require(("browserSession" in props) == allowed, f"{where}.browserSession: wrong tool scope")
    require("browserSession" not in schema.get("required", ()), f"{where}.browserSession must be optional")
    if allowed:
        compare(props["browserSession"], SESSION_SCHEMA, f"{where}.browserSession")


def check_catalogues(actual, contract, check_scope):
    profiles = contract["profiles"]
    check_keys(actual, PROFILES, "startup modes")
    for mode, profile in PROFILES.items():
        views = {"list": profiles[profile]}
        if mode in ("auto", "plan"):
            views["detailed"] = [name for name in profiles["full"] if name != "tools"]
        if profile == "lazy":
            views["enabled"] = profiles["full"]
        check_keys(actual[mode], views, mode)
        for view, names in views.items():
            label = f"{mode}/{view}"
            listing = actual[mode][view]
            compare([t["name"] for t in listing], names, label + ".order")
            for name, tool in zip(names, listing):
                where = f"{label}.{name}"
                check_keys(tool, TOOL_KEYS, where)
                require(isinstance(tool["description"], str) and tool["description"].strip(),
                        f"{where}: missing tool description")
                expected = contract["tools"][name]
                compare(tool["annotations"], expected["annotations"], where + ".annotations")
                schema = schema_contract(tool["inputSchema"])
                if check_scope:
                    check_session(name, schema, where)
                target = expected["inputSchema"]
                if mode == "plan" and name not in {"health", "tools"}:
                    target = {**target, "properties": {**target["properties"], **contract["plan"]}}
                compare(schema, target, where + ".inputSchema")


def check_runtime(actual, contract, check_scope=True):
    check_catalogues(actual["catalogues"], contract, check_scope)
    for key in ("actions", "paths", "patterns", "concurrency", "behavior"):
        compare(actual[key], contract[key], key)
    for key in ("settings", "config"):
        compare(field_contract(actual[key]), contract[key], key)
    probes = contract["startup"]
    compare(actual["startup"], {**probes, "invalid": probes["defaults"]}, "startup")


def check_contract(contract):
    compare(contract["version"], 1, "contract version")
    names = [action["name"] for action in contract["actions"]]
    require(len(names) == len(set(names)) == 28, "expected 28 distinct actions")
    check_keys(contract["tools"], names, "tools")
    check_keys(contract["profiles"]["full"], names, "full tool profile")
    for name, tool in contract["tools"].items():
        check_session(name, tool["inputSchema"], name)
        check_keys(tool["annotations"], HINTS, name + ".annotations")
        require(all(type(v) is bool for v in tool["annotations"].values()), f"{name}: invalid hint")
    check_keys(contract["paths"], {key for key, field in contract["settings"].items() if not field.get("command")},
               "persistent settings")
    require(len(set(contract["paths"].values())) == len(contract["paths"]), "duplicate setting path")
    require(len(contract["concurrency"]) == len(set(contract["concurrency"].values())) == 6,
            "expected 6 distinct concurrency overrides")
    for path in [*contract["paths"].values(), *contract["concurrency"].values()]:
        require(path in contract["config"], f"undefined configuration path {path}")
    check_keys([key for key in contract["ids"] if key.startswith("CFG-")],
               [key for key in EXPECTED_IDS if key.startswith("CFG-")], "setting identifiers")
    check_keys([key for key in contract["ids"] if key.startswith("ENV-")],
               [key for key in EXPECTED_IDS if key.startswith("ENV-")], "environment identifiers")
    fields = [value for key, value in contract["ids"].items() if key.startswith("CFG-")]
    check_keys(fields, contract["settings"], "documented settings")
    require(len(set(contract["ids"].values())) == len(contract["ids"]), "duplicate setting or variable")
    check_keys(contract["features"], EXPECTED_IDS - set(TOOL_IDS) - set(contract["ids"]), "feature identifiers")


def marked(value):
    return f"`{value}`"


def field_summary(field):
    kind = field["type"]
    if "values" in field:
        kind = " / ".join(field["values"])
    elif kind == "integer":
        kind = f"{field['min']}–{field['max']}"
    elif kind == "domains":
        kind = f"最多 {field['maxItems']} 个域名，每个不超过 {field['maxLength']} 个字符"
    elif kind == "browserSession":
        kind = "工作区名，最多 64 个字符"
    elif kind == "tools":
        return f"工具短名称列表，默认启用全部 {len(field['default'])} 项"
    elif kind == "text":
        kind = f"文本，最多 {field['maxLength']} 个字符"
    elif kind == "shortcut":
        kind = "快捷键"
    elif kind == "boolean":
        kind = "布尔值"
    return f"{kind}，默认 {marked(json.dumps(field['default'], ensure_ascii=False))}"


def parameters(schema):
    required = set(schema.get("required", []))
    return "、".join(marked(key) + ("（必填）" if key in required else "") for key in schema["properties"]) or "无"


def source_link(name):
    return f"[{Path(name).name}](../../{name})"


@lru_cache(maxsize=None)
def source_text(filename):
    file = (ROOT / filename).resolve()
    require(ROOT in file.parents and file.is_file(), f"invalid implementation path {filename}")
    return file.read_text(encoding="utf-8-sig").casefold()


def check_matrix(text, contract, variables):
    rows, overrides = {}, {}
    for number, line in enumerate(text.splitlines(), 1):
        if not line.startswith("| `"):
            continue
        require(line.endswith(" |"), f"line {number}: incomplete row")
        cells = [cell.strip() for cell in line[1:-1].split("|")]
        ident = cells[0].strip("`")
        table = overrides if ident.startswith("WCU_") else rows
        require(cells[0] == marked(ident) and ident not in table, f"line {number}: invalid or duplicate {ident}")
        require(len(cells) == (3 if table is overrides else 4) and all(cells), f"line {number}: invalid {ident}")
        table[ident] = cells[1:]
    check_keys(rows, EXPECTED_IDS, "coverage")
    check_keys(overrides, contract["concurrency"], "concurrency overrides")
    for env, dest in contract["concurrency"].items():
        compare(overrides[env], [marked(dest), field_summary(contract["config"][dest])], env)
    for key, action in zip(TOOL_IDS, contract["actions"]):
        name = action["name"]
        compare(rows[key][0], marked(name), key + ".name")
        compare(rows[key][2], parameters(contract["tools"][name]["inputSchema"]), key + ".parameters")
    for key, entry in contract["features"].items():
        compare(rows[key][0], entry["title"], key + ".title")
        compare(rows[key][2], source_link(entry["file"]), key + ".file")
        require(entry["marker"].casefold() in source_text(entry["file"]),
                f"{key}: missing {entry['marker']} in {entry['file']}")
    for key, name in contract["ids"].items():
        label, usage, detail = rows[key]
        compare(label, marked(name), key + ".name")
        if key.startswith("CFG-"):
            field = contract["settings"][name]
            if field.get("command"):
                dest = "进度浮窗预览命令" if name == "progressPreviewToken" else "接管横幅预览命令"
            else:
                dest = marked(contract["paths"][name])
            compare(usage, dest, key + ".binding")
            compare(detail, field_summary(field), key + ".constraints")
        else:
            require(detail in {source_link(file) for file in variables.get(name, ())},
                    f"{key}: {name} not used by the documented component")
    for key, cells in rows.items():
        if not key.startswith("CFG-"):
            require(len(cells[1]) >= 6, f"{key}: missing acceptance criterion")
    return len(rows)


def check_environment(contract, variables):
    documented = {name for key, name in contract["ids"].items() if key.startswith("ENV-")}
    expected = documented | set(contract["concurrency"]) | set(contract["internalEnvironment"])
    check_keys(variables, expected, "effective environment variables")


def negative_cases(actual, contract, variables, text):
    """Mutate a validated observation and check the exact reason for rejection."""
    results = []

    def reject(label, fragment, run):
        try:
            run()
        except ValueError as error:
            require(fragment in str(error), f"{label}: failed for the wrong reason: {error}")
            results.append({"case": label, "rejected": True, "error": str(error)})
            return
        raise ValueError(f"{label}: incompatible change accepted")

    def mutate(label, fragment, apply):
        sample = copy.deepcopy(actual)
        apply(sample)
        reject(label, fragment, lambda: check_runtime(sample, contract))

    def tool(sample, name, mode="auto", projection="list"):
        return next(t for t in sample["catalogues"][mode][projection] if t["name"] == name)

    def props(*args):
        return tool(*args)["inputSchema"]["properties"]

    mutate("browserSession_required", "browserSession must be optional",
           lambda s: tool(s, "snapshot")["inputSchema"].setdefault("required", []).append("browserSession"))
    mutate("browserSession_non_whitelisted", "health.browserSession",
           lambda s: props(s, "health").update(browserSession=SESSION_SCHEMA))
    mutate("constraint_tampered_plan_maxItems", "plan.maxItems",
           lambda s: props(s, "snapshot", "plan")["plan"].update(maxItems=7))
    mutate("nested_param_tampered_batch_description", "description.maxLength",
           lambda s: props(s, "batch")["testCase"]["properties"]["description"].update(maxLength=499))
    mutate("extra_annotation_added", "unexpectedHint",
           lambda s: tool(s, "health")["annotations"].update(unexpectedHint=True))
    mutate("description_projection", "steps.items.additionalProperties",
           lambda s: props(s, "batch", "auto", "detailed")["steps"]["items"].update(additionalProperties=True))
    mutate("lazy_session_scope", "snapshot.browserSession",
           lambda s: props(s, "snapshot", "lazy", "enabled").pop("browserSession"))
    mutate("custom_order", "custom/list.order",
           lambda s: s["catalogues"]["custom"]["list"].reverse())
    mutate("settings_limit", "browserSignInSites.maxItems",
           lambda s: s["settings"]["browserSignInSites"].update(maxItems=65))
    mutate("configuration_default", "concurrency.maxBrowserSessions.default",
           lambda s: s["config"]["concurrency.maxBrowserSessions"].update(default=9))
    mutate("wrong_variable_binding", "WCU_MAX_BROWSER_SESSIONS",
           lambda s: s["concurrency"].update(WCU_MAX_BROWSER_SESSIONS="concurrency.signInPolicy"))
    mutate("invalid_startup_limit", "invalid.concurrency.maxBrowserSessions",
           lambda s: s["startup"]["invalid"]["concurrency"].update(maxBrowserSessions=33))
    mutate("browser_setting_precedence", "configured.browser.visible",
           lambda s: s["startup"]["configured"]["browser"].update(visible=True))
    mutate("workflow_inputs_exclusive", "behavior.workflowWithBothInputs",
           lambda s: s["behavior"].update(workflowWithBothInputs=True))
    mutate("queued_independent_target", "behavior.targetOrder",
           lambda s: s["behavior"]["targetOrder"].reverse())
    mutate("screenshot_slots", "behavior.screenshotPeak",
           lambda s: s["behavior"].update(screenshotPeak=3))
    reduced = dict(variables)
    reduced.pop("WCU_BROWSER_SESSION")
    reject("variable_not_used", "WCU_BROWSER_SESSION", lambda: check_environment(contract, reduced))
    removed = "\n".join(line for line in text.splitlines() if not line.startswith("| " + marked("C-129")))
    reject("missing_feature", "C-129", lambda: check_matrix(removed, contract, variables))
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--expect-browser-session", action="store_true",
                        help="Check optional browserSession scope and constraints in every projection")
    parser.add_argument("--self-test-negatives", action="store_true",
                        help="Verify rejection of incompatible interfaces and missing coverage")
    args = parser.parse_args()
    try:
        contract = decode((HERE / "interface-contract.json").read_text(encoding="utf-8-sig"))
        check_contract(contract)
        text = (HERE.parent / "parity-matrix.md").read_text(encoding="utf-8-sig")
        variables = environment_reads()
        check_environment(contract, variables)
        count = check_matrix(text, contract, variables)
        actual = observe()
        check_runtime(actual, contract, args.expect_browser_session or args.self_test_negatives)
        report = {
            "passed": True, "covered": count, "total": len(EXPECTED_IDS),
            "tools": len(actual["actions"]), "browserSessionTools": len(SESSION_TOOLS),
            "settings": len(actual["settings"]), "configPaths": len(actual["config"]),
            "environment": sum(key.startswith("ENV-") for key in contract["ids"]),
            "concurrencyOverrides": len(actual["concurrency"]), "effectiveVariables": len(variables),
            "startupModes": len(actual["catalogues"]), "behaviorChecks": len(actual["behavior"]),
        }
        if args.self_test_negatives:
            results = negative_cases(actual, contract, variables, text)
            report.update(negativeCases=len(results), results=results)
        print(json.dumps(report, ensure_ascii=False))
        return 0
    except (OSError, ValueError, TypeError, KeyError, AttributeError, StopIteration,
            subprocess.TimeoutExpired) as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
