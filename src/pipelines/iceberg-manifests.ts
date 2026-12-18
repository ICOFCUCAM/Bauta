import type { AvroSchema } from './avro.js';

/**
 * The Avro schemas of Iceberg (format version 2) manifests and manifest lists, with the field ids
 * the table specification assigns. Optional fields are unions with null.
 */

const opt = (type: AvroSchema) => ['null', type];

const intMap = (name: string, id: number, k: number, v: number, valueType: AvroSchema = 'long') => ({
  name,
  type: opt({
    type: 'array',
    logicalType: 'map',
    items: {
      type: 'record',
      name: `k${k}_v${v}`,
      fields: [
        { name: 'key', type: 'int', 'field-id': k },
        { name: 'value', type: valueType, 'field-id': v },
      ],
    },
  }),
  default: null,
  'field-id': id,
});

export const DATA_FILE_SCHEMA: AvroSchema = {
  type: 'record',
  name: 'r2',
  fields: [
    { name: 'content', type: 'int', 'field-id': 134 },
    { name: 'file_path', type: 'string', 'field-id': 100 },
    { name: 'file_format', type: 'string', 'field-id': 101 },
    { name: 'partition', type: { type: 'record', name: 'r102', fields: [] }, 'field-id': 102 },
    { name: 'record_count', type: 'long', 'field-id': 103 },
    { name: 'file_size_in_bytes', type: 'long', 'field-id': 104 },
    intMap('column_sizes', 108, 117, 118),
    intMap('value_counts', 109, 119, 120),
    intMap('null_value_counts', 110, 121, 122),
    intMap('nan_value_counts', 137, 138, 139),
    intMap('lower_bounds', 125, 126, 127, 'bytes'),
    intMap('upper_bounds', 128, 129, 130, 'bytes'),
    { name: 'key_metadata', type: opt('bytes'), default: null, 'field-id': 131 },
    {
      name: 'split_offsets',
      type: opt({ type: 'array', items: 'long', 'element-id': 133 }),
      default: null,
      'field-id': 132,
    },
    {
      name: 'equality_ids',
      type: opt({ type: 'array', items: 'int', 'element-id': 136 }),
      default: null,
      'field-id': 135,
    },
    { name: 'sort_order_id', type: opt('int'), default: null, 'field-id': 140 },
  ],
};

export const MANIFEST_ENTRY_SCHEMA: AvroSchema = {
  type: 'record',
  name: 'manifest_entry',
  fields: [
    { name: 'status', type: 'int', 'field-id': 0 },
    { name: 'snapshot_id', type: opt('long'), default: null, 'field-id': 1 },
    { name: 'sequence_number', type: opt('long'), default: null, 'field-id': 3 },
    { name: 'file_sequence_number', type: opt('long'), default: null, 'field-id': 4 },
    { name: 'data_file', type: DATA_FILE_SCHEMA, 'field-id': 2 },
  ],
};

export const MANIFEST_FILE_SCHEMA: AvroSchema = {
  type: 'record',
  name: 'manifest_file',
  fields: [
    { name: 'manifest_path', type: 'string', 'field-id': 500 },
    { name: 'manifest_length', type: 'long', 'field-id': 501 },
    { name: 'partition_spec_id', type: 'int', 'field-id': 502 },
    { name: 'content', type: 'int', 'field-id': 517 },
    { name: 'sequence_number', type: 'long', 'field-id': 515 },
    { name: 'min_sequence_number', type: 'long', 'field-id': 516 },
    { name: 'added_snapshot_id', type: 'long', 'field-id': 503 },
    { name: 'added_files_count', type: 'int', 'field-id': 504 },
    { name: 'existing_files_count', type: 'int', 'field-id': 505 },
    { name: 'deleted_files_count', type: 'int', 'field-id': 506 },
    { name: 'added_rows_count', type: 'long', 'field-id': 512 },
    { name: 'existing_rows_count', type: 'long', 'field-id': 513 },
    { name: 'deleted_rows_count', type: 'long', 'field-id': 514 },
    {
      name: 'partitions',
      type: opt({
        type: 'array',
        'element-id': 508,
        items: {
          type: 'record',
          name: 'r508',
          fields: [
            { name: 'contains_null', type: 'boolean', 'field-id': 509 },
            { name: 'contains_nan', type: opt('boolean'), default: null, 'field-id': 518 },
            { name: 'lower_bound', type: opt('bytes'), default: null, 'field-id': 510 },
            { name: 'upper_bound', type: opt('bytes'), default: null, 'field-id': 511 },
          ],
        },
      }),
      default: null,
      'field-id': 507,
    },
    { name: 'key_metadata', type: opt('bytes'), default: null, 'field-id': 519 },
  ],
};

export interface ManifestFile {
  manifest_path: string;
  manifest_length: number | bigint;
  partition_spec_id: number;
  content: number;
  sequence_number: number | bigint;
  min_sequence_number: number | bigint;
  added_snapshot_id: number | bigint;
  added_files_count: number;
  existing_files_count: number;
  deleted_files_count: number;
  added_rows_count: number | bigint;
  existing_rows_count: number | bigint;
  deleted_rows_count: number | bigint;
  partitions: unknown[] | null;
  key_metadata: Buffer | null;
}

/** A manifest list entry as read (format v1 lists name some counts differently and have no sequence numbers). */
export function manifestFileOf(r: Record<string, unknown>): ManifestFile {
  return {
    manifest_path: String(r.manifest_path),
    manifest_length: r.manifest_length as bigint,
    partition_spec_id: Number(r.partition_spec_id ?? 0),
    content: Number(r.content ?? 0),
    sequence_number: (r.sequence_number as bigint) ?? 0n,
    min_sequence_number: (r.min_sequence_number as bigint) ?? 0n,
    added_snapshot_id: r.added_snapshot_id as bigint,
    added_files_count: Number(r.added_files_count ?? r.added_data_files_count ?? 0),
    existing_files_count: Number(r.existing_files_count ?? r.existing_data_files_count ?? 0),
    deleted_files_count: Number(r.deleted_files_count ?? r.deleted_data_files_count ?? 0),
    added_rows_count: (r.added_rows_count as bigint) ?? 0n,
    existing_rows_count: (r.existing_rows_count as bigint) ?? 0n,
    deleted_rows_count: (r.deleted_rows_count as bigint) ?? 0n,
    partitions: (r.partitions as unknown[] | null) ?? null,
    key_metadata: (r.key_metadata as Buffer | null) ?? null,
  };
}
