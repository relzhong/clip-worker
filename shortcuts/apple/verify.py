#!/usr/bin/env python3
"""Post-build assertions for compiled Apple Shortcuts."""

import collections
import plistlib
import re
import sys

LOCALIZED_TYPE_NAMES = [
    "图像", "图片", "照片", "文件", "文件夹", "视频", "影片", "音频", "压缩", "文本", "字符串",
]

PLATFORM_ONLY_ACTIONS = {
    "is.workflow.actions.vibrate": "iOS/iPadOS only",
    "is.workflow.actions.file.reveal": "macOS only",
}


def unguarded_platform_actions(actions):
    found = []
    depth = 0
    for a in actions:
        aid = a.get("WFWorkflowActionIdentifier")
        if aid == "is.workflow.actions.conditional":
            mode = (a.get("WFWorkflowActionParameters") or {}).get("WFControlFlowMode")
            if mode == 0:
                depth += 1
            elif mode == 2:
                depth = max(0, depth - 1)
            continue
        if aid in PLATFORM_ONLY_ACTIONS and depth == 0:
            found.append((aid, PLATFORM_ONLY_ACTIONS[aid]))
    return found


def collect_compared_strings(obj, out):
    if isinstance(obj, dict):
        if "WFConditionalActionString" in obj and isinstance(obj["WFConditionalActionString"], str):
            out.append(obj["WFConditionalActionString"])
        for v in obj.values():
            collect_compared_strings(v, out)
    elif isinstance(obj, list):
        for v in obj:
            collect_compared_strings(v, out)


def main():
    if len(sys.argv) != 3:
        print("Usage: verify.py <source.cherri> <unsigned.shortcut>")
        return 2

    src_path, plist_path = sys.argv[1], sys.argv[2]
    failures = []

    src = open(src_path, encoding="utf-8").read()
    declared = re.findall(r'^#question\s+([A-Za-z0-9_]+)', src, re.M)

    with open(plist_path, "rb") as f:
        data = plistlib.load(f)

    actions = data.get("WFWorkflowActions") or []
    if not actions:
        print(f"✗ {plist_path}: missing WFWorkflowActions")
        return 1

    print(f"── verify {plist_path} ({len(actions)} actions)")

    # 1. Import questions
    questions = data.get("WFWorkflowImportQuestions", [])
    if len(questions) != len(declared):
        failures.append(f"import question count mismatch: source={len(declared)}, plist={len(questions)}")
    missing_idx = [i for i, q in enumerate(questions) if not isinstance(q.get("ActionIndex"), int)]
    if missing_idx:
        failures.append(f"import questions missing ActionIndex: {missing_idx}")
    print(f"   import questions: {len(questions)} (ActionIndex={[q.get('ActionIndex') for q in questions]})")

    # 2. No localized type comparisons
    compared = []
    for a in actions:
        if a.get("WFWorkflowActionIdentifier") == "is.workflow.actions.conditional":
            collect_compared_strings(a.get("WFWorkflowActionParameters", {}), compared)
    bad_names = sorted({s for s in compared if s in LOCALIZED_TYPE_NAMES})
    if bad_names:
        failures.append(f"localized type comparison found: {bad_names}")

    # 3. Platform-only actions must be guarded by conditionals
    unguarded = unguarded_platform_actions(actions)
    if unguarded:
        failures.append(f"unguarded platform-only actions: {unguarded}")

    # 4. Multipart form fields must be patched to WFItemType=5
    for a in actions:
        params = a.get("WFWorkflowActionParameters") or {}
        if params.get("WFHTTPBodyType") != "Form":
            continue
        items = ((params.get("WFFormValues") or {}).get("Value") or {}).get(
            "WFDictionaryFieldValueItems"
        ) or []
        for it in items:
            if ((it.get("WFValue") or {}).get("Value") or {}).get("string") == "PLACEHOLDER":
                failures.append("unpatched PLACEHOLDER found in multipart form")
            if it.get("WFItemType") != 5:
                failures.append(f"multipart form field WFItemType={it.get('WFItemType')}, expected 5")
            if (it.get("WFValue") or {}).get("WFSerializationType") != "WFTokenAttachmentParameterState":
                failures.append("multipart form field has wrong WFSerializationType")

    ids = collections.Counter(a.get("WFWorkflowActionIdentifier") for a in actions)
    print(f"   types: {data.get('WFWorkflowTypes', [])} | top actions: {ids.most_common(3)}")

    for err in failures:
        print(f"   ✗ {err}")
    print("   result:", "FAIL" if failures else "PASS")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
