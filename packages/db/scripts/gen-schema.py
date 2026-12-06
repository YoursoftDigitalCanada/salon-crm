#!/usr/bin/env python3
"""Generate prisma/schema/*.prisma from scripts/schema-spec.txt.

Usage: python3 packages/db/scripts/gen-schema.py
Every model gets id/created_at/updated_at (+ deleted_at unless `nosoft`, + tenant_id if `tenant`).
Tenant models also get @@unique([tenantId, id]) so SQL can add composite (tenant_id, x_id) foreign keys.
Back-relation fields are generated on the parent model automatically.
"""
from __future__ import annotations

import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SPEC = ROOT / "scripts" / "schema-spec.txt"
OUT = ROOT / "prisma" / "schema"

TYPES = {
    "uuid": ("String", "@db.Uuid"),
    "text": ("String", None),
    "citext": ("String", "@db.Citext"),
    "int": ("Int", None),
    "bigint": ("BigInt", None),
    "bool": ("Boolean", None),
    "money": ("Decimal", "@db.Decimal(12, 2)"),
    "dec4": ("Decimal", "@db.Decimal(12, 4)"),
    "float": ("Float", None),
    "ts": ("DateTime", "@db.Timestamptz(3)"),
    "date": ("DateTime", "@db.Date"),
    "time": ("String", None),
    "json": ("Json", None),
    "text[]": ("String[]", None),
    "uuid[]": ("String[]", "@db.Uuid"),
}


def camel(s: str) -> str:
    head, *rest = s.split("_")
    return head + "".join(p[:1].upper() + p[1:] for p in rest)


def lower_first(s: str) -> str:
    return s[:1].lower() + s[1:]


def plural(s: str) -> str:
    if s.endswith("y") and s[-2:-1] not in "aeiou":
        return s[:-1] + "ies"
    if s.endswith(("s", "x", "sh", "ch")):
        return s + "es"
    return s + "s"


def parse(text: str):
    enums: dict[str, list[str]] = {}
    models: list[dict] = []
    cur = None
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].rstrip() if not raw.lstrip().startswith("@@") else raw.rstrip()
        if not line.strip():
            continue
        if line.startswith("enum "):
            _, name, *values = line.split()
            enums[name] = values
            continue
        if line.startswith("model "):
            parts = line.split()
            opts = parts[3:]
            cur = {
                "name": parts[1],
                "table": parts[2],
                "tenant": "tenant" in opts,
                "soft": "nosoft" not in opts,
                "file": next((o.split("=", 1)[1] for o in opts if o.startswith("file=")), "misc"),
                "fields": [],
                "block": [],
            }
            models.append(cur)
            continue
        assert cur is not None, f"field outside model: {raw}"
        s = line.strip()
        if s.startswith("@@"):
            cur["block"].append(s)
            continue
        m = re.match(r"^(\w+)\s+(\S+?)(\?)?(?:\s+(.*))?$", s)
        assert m, f"bad field line: {raw}"
        name, typ, opt, rest = m.group(1), m.group(2), bool(m.group(3)), m.group(4) or ""
        f = {"name": name, "type": typ, "optional": opt, "fk": None, "on_delete": None, "default": None, "unique": False}
        fk = re.search(r"->\s*(\w+)(?:\s+(cascade|setnull|restrict))?", rest)
        if fk:
            f["fk"], f["on_delete"] = fk.group(1), fk.group(2)
        d = re.search(r"default=(\[[^\]]*\]|\"[^\"]*\"|\S+)", rest)
        if d:
            f["default"] = d.group(1)
        f["unique"] = bool(re.search(r"(^|\s)unique(\s|$)", rest))
        cur["fields"].append(f)
    return enums, models


def default_attr(f, enums) -> str:
    v = f["default"]
    if v is None:
        return ""
    t = f["type"]
    if t.startswith("Enum:"):
        return f" @default({v})"
    if t in ("text", "citext", "time"):
        return f" @default({v})" if v.startswith('"') else f' @default("{v}")'
    if t == "json":
        inner = v.strip('"').replace('"', '\\"')
        return f' @default("{inner}")'
    if t in ("text[]",):
        return f" @default({v})"
    return f" @default({v})"


def main() -> int:
    enums, models = parse(SPEC.read_text())
    by_name = {m["name"]: m for m in models}
    back: dict[str, list[str]] = defaultdict(list)

    # count FKs per (child, parent) to name back-relations unambiguously
    pair_count: dict[tuple[str, str], int] = defaultdict(int)
    for m in models:
        for f in m["fields"]:
            if f["fk"]:
                assert f["fk"] in by_name, f"{m['name']}.{f['name']} -> unknown model {f['fk']}"
                pair_count[(m["name"], f["fk"])] += 1

    rendered: dict[str, list[str]] = {}
    for m in models:
        lines = [f"model {m['name']} {{", '  id        String   @id @default(dbgenerated("gen_random_uuid()")) @db.Uuid']
        if m["tenant"]:
            lines.append("  tenantId  String   @map(\"tenant_id\") @db.Uuid")
        for f in m["fields"]:
            if f["name"] == "tenant_id" and m["tenant"]:
                continue
            fname = camel(f["name"])
            t = f["type"]
            if t.startswith("Enum:"):
                ptype, native = t.split(":", 1)[1], None
            elif t.startswith("unsupported:"):
                ptype, native = f'Unsupported("{t.split(":", 1)[1]}")', None
            else:
                ptype, native = TYPES[t]
            q = "?" if f["optional"] else ""
            attrs = ""
            if f["unique"]:
                attrs += " @unique"
            attrs += default_attr(f, enums)
            if fname != f["name"]:
                attrs += f' @map("{f["name"]}")'
            if native:
                attrs += f" {native}"
            lines.append(f"  {fname} {ptype}{q}{attrs}")
            if f["fk"]:
                parent = f["fk"]
                rel = f"{m['name']}_{fname}"
                field_base = fname[:-2] if fname.endswith("Id") else fname + "Rel"
                if field_base in (camel(x["name"]) for x in m["fields"]):
                    field_base += "Rel"
                od = {"cascade": "Cascade", "setnull": "SetNull", "restrict": "NoAction"}.get(
                    f["on_delete"] or ("setnull" if f["optional"] else "restrict")
                )
                lines.append(
                    f'  {field_base} {parent}{q} @relation("{rel}", fields: [{fname}], references: [id], onDelete: {od})'
                )
                base = plural(lower_first(m["name"]))
                back_name = base if pair_count[(m["name"], parent)] == 1 and parent != m["name"] else f"{base}By{field_base[:1].upper()}{field_base[1:]}"
                back[parent].append(f'  {back_name} {m["name"]}[] @relation("{rel}")')
        lines.append('  createdAt DateTime  @default(now()) @map("created_at") @db.Timestamptz(3)')
        lines.append('  updatedAt DateTime  @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)')
        if m["soft"]:
            lines.append('  deletedAt DateTime? @map("deleted_at") @db.Timestamptz(3)')
        rendered[m["name"]] = lines

    files: dict[str, list[str]] = defaultdict(list)
    for m in models:
        lines = rendered[m["name"]] + back.get(m["name"], [])
        block = list(m["block"])
        if m["tenant"]:
            block = ["@@unique([tenantId, id])", "@@index([tenantId])"] + block
        lines.append("")
        lines += [f"  {b}" for b in block]
        lines.append(f'  @@map("{m["table"]}")')
        lines.append("}")
        files[m["file"]].append("\n".join(lines))

    OUT.mkdir(parents=True, exist_ok=True)
    for old in OUT.glob("*.prisma"):
        old.unlink()
    header = "// GENERATED by packages/db/scripts/gen-schema.py from scripts/schema-spec.txt. Edit the spec, then regenerate.\n\n"
    (OUT / "base.prisma").write_text(
        header
        + 'generator client {\n  provider        = "prisma-client-js"\n  output          = "../../generated/client"\n  previewFeatures = ["postgresqlExtensions"]\n}\n\n'
        + 'datasource db {\n  provider   = "postgresql"\n  extensions = [citext, btree_gist, pg_trgm]\n}\n\n'
        + "\n\n".join(f"enum {n} {{\n" + "\n".join(f"  {v}" for v in vals) + "\n}" for n, vals in enums.items())
        + "\n"
    )
    for name, blocks in files.items():
        (OUT / f"{name}.prisma").write_text(header + "\n\n".join(blocks) + "\n")
    print(f"{len(models)} models, {len(enums)} enums -> {', '.join(sorted(files))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
