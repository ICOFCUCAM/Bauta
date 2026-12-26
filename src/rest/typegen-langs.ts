import type { SchemaCache, Table } from './schema.js';

/**
 * Types for the exposed schema in the languages BautaBase has clients for (M5.4): Python, Dart, Swift,
 * Kotlin and C#, next to TypeScript (typegen.ts). Each gives a row type per table and view, an
 * insert type per table (columns with a default or that accept null may be left out), and the
 * enums. JSON keys are always the column names exactly; property names follow each language's
 * conventions. Dates and times are strings, as the API sends them.
 */
export const TYPE_LANGS = ['typescript', 'python', 'dart', 'swift', 'kotlin', 'csharp'] as const;
export type TypeLang = (typeof TYPE_LANGS)[number];

type Kind =
  | { k: 'int' | 'long' | 'double' | 'bool' | 'string' | 'json' | 'unknown' }
  | { k: 'enum'; type: string }
  | { k: 'array'; of: Kind };

const INT = new Set(['smallint', 'integer', 'int2', 'int4', 'oid']);
const LONG = new Set(['bigint', 'int8']);
const DOUBLE = new Set(['real', 'double precision', 'float4', 'float8']);
const STRING_PREFIXES = [
  'text',
  'character',
  'varchar',
  'char',
  'uuid',
  'date',
  'time',
  'timestamp',
  'interval',
  'inet',
  'cidr',
  'macaddr',
  'citext',
  'bytea',
  'money',
  'name',
  'tsvector',
  'tsquery',
  'bit',
  'xml',
];

function kindOf(pg: string, enums: Map<string, string>): Kind {
  if (pg.endsWith('[]')) return { k: 'array', of: kindOf(pg.slice(0, -2), enums) };
  const base = pg
    .replace(/\(.*\)$/, '')
    .replace(/^public\./, '')
    .replace(/^"|"$/g, '');
  if (enums.has(base)) return { k: 'enum', type: enums.get(base)! };
  if (INT.has(base)) return { k: 'int' };
  if (LONG.has(base)) return { k: 'long' };
  // numeric is a double here: exact decimals arrive as JSON numbers.
  if (DOUBLE.has(base) || base.startsWith('numeric') || base === 'decimal') return { k: 'double' };
  if (base === 'boolean' || base === 'bool') return { k: 'bool' };
  if (base === 'json' || base === 'jsonb') return { k: 'json' };
  if (STRING_PREFIXES.some((p) => base.startsWith(p))) return { k: 'string' };
  return { k: 'unknown' };
}

const words = (s: string) => s.split(/[^A-Za-z0-9]+/).filter(Boolean);
const pascal = (s: string) => {
  const p = words(s)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('');
  return /^[0-9]/.test(p) || !p ? `T${p}` : p;
};
const camel = (s: string) => {
  const p = pascal(s);
  return p[0].toLowerCase() + p.slice(1);
};
/**
 * A double-quoted string literal: backslash and quote escaped (and $ where the language
 * interpolates it), every control or non-ASCII character as an escape in the language's syntax.
 * Names from the schema only ever reach the generated code this way or as sanitised identifiers.
 */
function lit(s: string, esc: (cp: number) => string, dollar = false): string {
  let out = '"';
  for (const c of s) {
    const cp = c.codePointAt(0)!;
    if (c === '\\' || c === '"' || (dollar && c === '$')) out += `\\${c}`;
    else if (cp < 0x20 || cp >= 0x7f) out += esc(cp);
    else out += c;
  }
  return `${out}"`;
}
const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');
const utf16 = (cp: number) =>
  String.fromCodePoint(cp)
    .split('')
    .map((u) => `\\u${hex(u.charCodeAt(0), 4)}`)
    .join('');
const pyStr = (s: string) => lit(s, (cp) => (cp > 0xffff ? `\\U${hex(cp, 8)}` : `\\u${hex(cp, 4)}`));
const csStr = (s: string) => lit(s, utf16);
const dq = (s: string) => lit(s, utf16, true); // Dart and Kotlin
const sq = (s: string) => lit(s, (cp) => `\\u{${hex(cp, 1)}}`); // Swift
/** The names, made unique by a numeric suffix where two would be the same after conversion. */
function uniq(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((n) => {
    let out = n;
    for (let i = 2; seen.has(out); i++) out = `${n}${i}`;
    seen.add(out);
    return out;
  });
}

type Field = { name: string; kind: Kind; nullable: boolean; optional: boolean };
type Rel = { name: string; type: string; fields: Field[] };

function model(schema: SchemaCache) {
  const tables = [...schema.tables.values()].sort((a, b) => a.name.localeCompare(b.name));
  const enumList = [...schema.enums.entries()].sort(([a], [b]) => a.localeCompare(b));
  // Type names are unique across enums, rows and inserts ("a_b" and "AB" would both be AB).
  const names = uniq([
    ...enumList.map(([n]) => pascal(n)),
    ...tables.flatMap((t) => (t.kind === 'table' ? [pascal(t.name), `${pascal(t.name)}Insert`] : [pascal(t.name)])),
  ]);
  const enumType = new Map(enumList.map(([n], i) => [n, names[i]]));
  let next = enumList.length;
  const fields = (t: Table, insert: boolean): Field[] =>
    [...t.columns.values()].map((c) => ({
      name: c.name,
      kind: kindOf(c.type, enumType),
      nullable: c.nullable,
      optional: insert && (c.nullable || c.hasDefault),
    }));
  const rels: Rel[] = [];
  for (const t of tables) {
    rels.push({ name: t.name, type: names[next++], fields: fields(t, false) });
    if (t.kind === 'table') rels.push({ name: t.name, type: names[next++], fields: fields(t, true) });
  }
  const enums = enumList.map(([n, labels]) => [n, labels, enumType.get(n)!] as const);
  return { rels, enums };
}

const HEADER = (c: string) =>
  `${c} Generated by BautaBase from the database schema. Do not edit by hand: regenerate with\n${c} \`bauta types --lang <language>\` or GET /rest/v1/_types?lang=<language>.\n`;

function python(schema: SchemaCache): string {
  const { rels, enums } = model(schema);
  const ty = (k: Kind): string =>
    k.k === 'array'
      ? `list[${ty(k.of)}]`
      : k.k === 'enum'
        ? k.type
        : { int: 'int', long: 'int', double: 'float', bool: 'bool', string: 'str', json: 'Json', unknown: 'Any' }[k.k];
  const out = [
    HEADER('#'),
    'from __future__ import annotations\n',
    'import sys',
    'from typing import Any, Literal, TypedDict, Union\n',
    // NotRequired is in typing from Python 3.11; on 3.10 it comes from typing_extensions (installed
    // with httpx there).
    'if sys.version_info >= (3, 11):',
    '    from typing import NotRequired',
    'else:',
    '    from typing_extensions import NotRequired\n',
    'Json = Union[str, int, float, bool, None, dict[str, "Json"], list["Json"]]\n',
  ];
  for (const [, labels, ET] of enums) out.push(`${ET} = Literal[${labels.map(pyStr).join(', ')}]\n`);
  for (const r of rels) {
    const entries = r.fields.map((f) => {
      let t = ty(f.kind) + (f.nullable ? ' | None' : '');
      if (f.optional) t = `NotRequired[${t}]`;
      return [f.name, t] as const;
    });
    // Keys that aren't Python names need the functional form.
    if (entries.every(([n]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && !PY_KEYWORDS.has(n)))
      out.push(
        `\nclass ${r.type}(TypedDict):\n${entries.length ? entries.map(([n, t]) => `    ${n}: ${t}`).join('\n') : '    pass'}\n`,
      );
    else
      out.push(
        `\n${r.type} = TypedDict(${pyStr(r.type)}, {${entries.map(([n, t]) => `${pyStr(n)}: ${t}`).join(', ')}})\n`,
      );
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}
const PY_KEYWORDS = new Set(
  'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'.split(
    ' ',
  ),
);

function dart(schema: SchemaCache): string {
  const { rels, enums } = model(schema);
  const ty = (k: Kind): string =>
    k.k === 'array'
      ? `List<${ty(k.of)}>`
      : k.k === 'enum'
        ? k.type
        : {
            int: 'int',
            long: 'int',
            double: 'double',
            bool: 'bool',
            string: 'String',
            json: 'Object?',
            unknown: 'Object?',
          }[k.k];
  const from = (k: Kind, v: string): string =>
    k.k === 'array'
      ? `(${v} as List<dynamic>).map((e) => ${from(k.of, 'e')}).toList()`
      : k.k === 'enum'
        ? `${k.type}.fromJson(${v} as String)`
        : k.k === 'double'
          ? `(${v} as num).toDouble()`
          : k.k === 'json' || k.k === 'unknown'
            ? v
            : `${v} as ${ty(k)}`;
  const to = (k: Kind, v: string): string =>
    k.k === 'array' ? `${v}.map((e) => ${to(k.of, 'e')}).toList()` : k.k === 'enum' ? `${v}.toJson()` : v;
  const out = [HEADER('//')];
  for (const [, labels, ET] of enums) {
    const E = ET;
    out.push(`enum ${E} {
${uniq(labels.map(camel))
  .map((m, i) => `  ${dartIdent(m)}(${dq(labels[i])})`)
  .join(',\n')};

  const ${E}(this.value);
  final String value;
  static ${E} fromJson(String v) => values.firstWhere((e) => e.value == v);
  String toJson() => value;
}
`);
  }
  for (const r of rels) {
    const props = uniq(r.fields.map((f) => camel(f.name)));
    const fs = r.fields.map((f, i) => ({
      f,
      prop: dartIdent(props[i]),
      t: ty(f.kind) + (f.nullable || f.optional ? (ty(f.kind).endsWith('?') ? '' : '?') : ''),
    }));
    out.push(`class ${r.type} {
  const ${r.type}(${fs.length ? `{${fs.map(({ f, prop }) => `${f.nullable || f.optional ? '' : 'required '}this.${prop}`).join(', ')}}` : ''});

${fs.map(({ prop, t }) => `  final ${t} ${prop};`).join('\n')}

  factory ${r.type}.fromJson(Map<String, dynamic> json) => ${r.type}(
${fs
  .map(({ f, prop }) => {
    const v = `json[${dq(f.name)}]`;
    // JSON values pass through as they are, null included.
    const guard = (f.nullable || f.optional) && f.kind.k !== 'json' && f.kind.k !== 'unknown';
    return `        ${prop}: ${guard ? `${v} == null ? null : ` : ''}${from(f.kind, v)},`;
  })
  .join('\n')}
      );

  Map<String, dynamic> toJson() => {
${fs
  .map(({ f, prop }) =>
    f.optional
      ? `        if (${prop} != null) ${dq(f.name)}: ${to(f.kind, `${prop}!`)},`
      : `        ${dq(f.name)}: ${f.nullable ? (f.kind.k === 'enum' || f.kind.k === 'array' ? `${prop} == null ? null : ${to(f.kind, `${prop}!`)}` : prop) : to(f.kind, prop)},`,
  )
  .join('\n')}
      };
}
`);
  }
  return out.join('\n');
}
const DART_RESERVED = new Set(
  'abstract as assert async await break case catch class const continue covariant default deferred do dynamic else enum export extends extension external factory false final finally for Function get hide if implements import in interface is late library mixin new null on operator part required rethrow return set show static super switch sync this throw true try typedef var void while with yield values index'.split(
    ' ',
  ),
);
const dartIdent = (s: string) => (DART_RESERVED.has(s) ? `${s}_` : s);

function swift(schema: SchemaCache): string {
  const { rels, enums } = model(schema);
  const ty = (k: Kind): string =>
    k.k === 'array'
      ? `[${ty(k.of)}]`
      : k.k === 'enum'
        ? k.type
        : {
            int: 'Int',
            long: 'Int64',
            double: 'Double',
            bool: 'Bool',
            string: 'String',
            json: 'AnyJSON',
            unknown: 'AnyJSON',
          }[k.k];
  const out = [
    HEADER('//'),
    `import Foundation

/// Any JSON value (json and jsonb columns).
public enum AnyJSON: Codable, Hashable, Sendable {
  case null, bool(Bool), number(Double), string(String), array([AnyJSON]), object([String: AnyJSON])

  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() { self = .null }
    else if let v = try? c.decode(Bool.self) { self = .bool(v) }
    else if let v = try? c.decode(Double.self) { self = .number(v) }
    else if let v = try? c.decode(String.self) { self = .string(v) }
    else if let v = try? c.decode([AnyJSON].self) { self = .array(v) }
    else { self = .object(try c.decode([String: AnyJSON].self)) }
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .null: try c.encodeNil()
    case .bool(let v): try c.encode(v)
    case .number(let v): try c.encode(v)
    case .string(let v): try c.encode(v)
    case .array(let v): try c.encode(v)
    case .object(let v): try c.encode(v)
    }
  }
}
`,
  ];
  for (const [, labels, ET] of enums)
    out.push(
      `public enum ${ET}: String, Codable, Hashable, Sendable, CaseIterable {\n${uniq(labels.map(camel))
        .map((m, i) => `  case ${swiftIdent(m)} = ${sq(labels[i])}`)
        .join('\n')}\n}\n`,
    );
  for (const r of rels) {
    const props = uniq(r.fields.map((f) => camel(f.name)));
    const fs = r.fields.map((f, i) => ({
      f,
      prop: swiftIdent(props[i]),
      t: ty(f.kind) + (f.nullable || f.optional ? '?' : ''),
    }));
    out.push(`public struct ${r.type}: Codable, Hashable, Sendable {
${fs.map(({ prop, t }) => `  public var ${prop}: ${t}`).join('\n')}

  public init(${fs.map(({ prop, t, f }) => `${prop}: ${t}${f.nullable || f.optional ? ' = nil' : ''}`).join(', ')}) {
${fs.map(({ prop }) => `    self.${prop} = ${prop}`).join('\n')}
  }
${
  fs.length
    ? `
  enum CodingKeys: String, CodingKey {
${fs.map(({ f, prop }) => `    case ${prop} = ${sq(f.name)}`).join('\n')}
  }
`
    : ''
}}
`);
  }
  return out.join('\n');
}
const SWIFT_RESERVED = new Set(
  'associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private protocol public rethrows static struct subscript typealias var break case continue default defer do else fallthrough for guard if in repeat return switch where while as Any catch false is nil super self Self throw throws true try'.split(
    ' ',
  ),
);
const swiftIdent = (s: string) => (SWIFT_RESERVED.has(s) ? `\`${s}\`` : s);

function kotlin(schema: SchemaCache): string {
  const { rels, enums } = model(schema);
  const ty = (k: Kind): string =>
    k.k === 'array'
      ? `List<${ty(k.of)}>`
      : k.k === 'enum'
        ? k.type
        : {
            int: 'Int',
            long: 'Long',
            double: 'Double',
            bool: 'Boolean',
            string: 'String',
            json: 'JsonElement',
            unknown: 'JsonElement',
          }[k.k];
  const out = [
    HEADER('//'),
    `@file:Suppress("unused")

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
`,
  ];
  for (const [, labels, ET] of enums)
    out.push(
      `@Serializable\nenum class ${ET} {\n${uniq(
        labels.map((l) => (pascal(l).toUpperCase() === pascal(l) ? pascal(l) : screaming(l))),
      )
        .map((m, i) => `    @SerialName(${dq(labels[i])}) ${kotlinIdent(m)},`)
        .join('\n')}\n}\n`,
    );
  for (const r of rels) {
    const props = uniq(r.fields.map((f) => camel(f.name)));
    const fs = r.fields.map((f, i) => ({
      f,
      prop: kotlinIdent(props[i]),
      t: ty(f.kind) + (f.nullable || f.optional ? '?' : ''),
    }));
    out.push(
      `@Serializable\ndata class ${r.type}(\n${fs.map(({ f, prop, t }) => `    @SerialName(${dq(f.name)}) val ${prop}: ${t}${f.nullable || f.optional ? ' = null' : ''},`).join('\n')}\n)\n`,
    );
  }
  return out.join('\n');
}
const screaming = (s: string) => {
  const w = words(s)
    .map((x) => x.toUpperCase())
    .join('_');
  return /^[0-9]/.test(w) || !w ? `V_${w}` : w;
};
const KOTLIN_RESERVED = new Set(
  'as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while'.split(
    ' ',
  ),
);
const kotlinIdent = (s: string) => (KOTLIN_RESERVED.has(s) ? `\`${s}\`` : s);

function csharp(schema: SchemaCache): string {
  const { rels, enums } = model(schema);
  const ty = (k: Kind): string =>
    k.k === 'array'
      ? `List<${ty(k.of)}>`
      : k.k === 'enum'
        ? k.type
        : {
            int: 'int',
            long: 'long',
            double: 'double',
            bool: 'bool',
            string: 'string',
            json: 'JsonElement',
            unknown: 'JsonElement',
          }[k.k];
  const out = [
    HEADER('//'),
    `// C# 11 or later (.NET 8): records, required and init members.
#nullable enable
using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Bauta.Generated;
`,
  ];
  // A converter per enum, so the JSON values are the Postgres labels on .NET 8 (JsonStringEnumMemberName is .NET 9).
  for (const [, labels, ET] of enums) {
    const E = ET;
    const members = uniq(labels.map((l) => pascal(l))).map((m, i) => [labels[i], csIdent(m)] as const);
    out.push(`[JsonConverter(typeof(${E}JsonConverter))]
public enum ${E}
{
${members.map(([, m]) => `    ${m},`).join('\n')}
}

public sealed class ${E}JsonConverter : JsonConverter<${E}>
{
    public override ${E} Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) =>
        reader.GetString() switch
        {
${members.map(([l, m]) => `            ${csStr(l)} => ${E}.${m},`).join('\n')}
            var other => throw new JsonException($"Unknown ${E} value {other}"),
        };

    public override void Write(Utf8JsonWriter writer, ${E} value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value switch
        {
${members.map(([l, m]) => `            ${E}.${m} => ${csStr(l)},`).join('\n')}
            _ => throw new JsonException($"Unknown ${E} value {value}"),
        });
}
`);
  }
  for (const r of rels) {
    // A property may not share its record's name.
    const names = uniq(r.fields.map((f) => (pascal(f.name) === r.type ? `${pascal(f.name)}Value` : pascal(f.name))));
    const props = r.fields.map((f, i) => {
      const t = ty(f.kind) + (f.nullable || f.optional ? '?' : '');
      const req = f.nullable || f.optional ? '' : 'required ';
      const ignore = f.optional ? '\n    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]' : '';
      return `    [JsonPropertyName(${csStr(f.name)})]${ignore}\n    public ${req}${t} ${csIdent(names[i])} { get; init; }`;
    });
    out.push(`public sealed record ${r.type}\n{\n${props.join('\n\n')}\n}\n`);
  }
  return out.join('\n');
}
const CS_RESERVED = new Set(
  'abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while'.split(
    ' ',
  ),
);
const csIdent = (s: string) => (CS_RESERVED.has(s) ? `@${s}` : s);

export function generateTypesFor(lang: Exclude<TypeLang, 'typescript'>, schema: SchemaCache): string {
  return { python, dart, swift, kotlin, csharp }[lang](schema);
}
