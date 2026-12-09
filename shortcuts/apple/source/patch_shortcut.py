#!/usr/bin/env python3
"""Patch plist structures that Cherri cannot express natively.

Currently patches:
  multipart/form-data file fields ("PLACEHOLDER" -> WFItemType=5 pointing at @item).
  Without WFItemType=5, Shortcuts serializes the field as plain text instead of a
  multipart file part and the server rejects the upload.

Usage: patch_shortcut.py <unsigned.shortcut> [variable_name=item] [field_name=file]
"""

import plistlib
import sys

PLACEHOLDER = "PLACEHOLDER"
FILE_ITEM_TYPE = 5


def _variable_attachment(variable: str) -> dict:
    return {"Type": "Variable", "VariableName": variable}


def patch(path: str, variable: str = "item", field: str = "file") -> int:
    with open(path, "rb") as f:
        workflow = plistlib.load(f)

    form_fields = 0

    for action in workflow.get("WFWorkflowActions", []):
        params = action.get("WFWorkflowActionParameters") or {}
        if params.get("WFHTTPBodyType") != "Form":
            continue
        form = params.get("WFFormValues")
        if not isinstance(form, dict):
            continue
        items = (form.get("Value") or {}).get("WFDictionaryFieldValueItems") or []
        for item in items:
            inner = (item.get("WFValue") or {}).get("Value") or {}
            if inner.get("string") != PLACEHOLDER:
                continue
            item["WFKey"] = {"Value": {"string": field}, "WFSerializationType": "WFTextTokenString"}
            item["WFItemType"] = FILE_ITEM_TYPE
            item["WFValue"] = {
                "Value": {
                    "Value": _variable_attachment(variable),
                    "WFSerializationType": "WFTextTokenAttachment",
                },
                "WFSerializationType": "WFTokenAttachmentParameterState",
            }
            form_fields += 1

    if form_fields > 0:
        with open(path, "wb") as f:
            plistlib.dump(workflow, f)
    return form_fields


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    patched = patch(
        sys.argv[1],
        sys.argv[2] if len(sys.argv) > 2 else "item",
        sys.argv[3] if len(sys.argv) > 3 else "file",
    )
    if patched:
        print(f"   patched multipart file field(s): {patched}")
