/**
 * Which controls each file of an evidence pack is relevant to. Version-pinned: a pack names the
 * table it used, and a changed table gets a new version. The identifiers are the frameworks' own
 * (SOC 2: the 2017 Trust Services Criteria; ISO/IEC 27001:2022 Annex A; GDPR Article 32(1)).
 * This is evidence relevant to a control, never a statement that the control is met.
 */

export const MAPPING_VERSION = 'bauta-evidence-controls/2026.12';

export const STATEMENT =
  'This pack holds facts collected from one BautaBase installation. Each file is mapped to controls it is ' +
  'evidence relevant to. It does not by itself show that any control is met, and it is not a statement ' +
  'of compliance with any framework or law: an auditor judges that, together with your own policies and procedures.';

export const FRAMEWORKS = {
  soc2: 'SOC 2 (AICPA Trust Services Criteria, 2017)',
  iso27001: 'ISO/IEC 27001:2022 Annex A',
  gdpr: 'GDPR (Regulation (EU) 2016/679) Article 32(1)',
} as const;

export interface Mapping {
  file: string;
  title: string;
  soc2: string[];
  iso27001: string[];
  gdpr: string[];
}

export const MAPPINGS: Mapping[] = [
  {
    file: 'posture/gates.json',
    title: 'Deployment security gates, with every pass, fail, warn and unknown',
    soc2: ['CC7.1'],
    iso27001: ['8.8', '8.9'],
    gdpr: ['Art. 32(1)(d)'],
  },
  {
    file: 'posture/audit.json',
    title: 'Sentinel posture audit: latest findings and the runs in the period',
    soc2: ['CC7.1'],
    iso27001: ['8.8', '8.9'],
    gdpr: ['Art. 32(1)(d)'],
  },
  {
    file: 'audit-log/chain.json',
    title: 'Audit log hash-chain verification and the chain head',
    soc2: ['CC7.2'],
    iso27001: ['8.15'],
    gdpr: ['Art. 32(1)(b)'],
  },
  {
    file: 'access/members.json',
    title: 'Studio members and their roles, two-factor and single sign-on use',
    soc2: ['CC6.1', 'CC6.2', 'CC6.3'],
    iso27001: ['5.15', '5.18', '8.2'],
    gdpr: ['Art. 32(1)(b)'],
  },
  {
    file: 'access/tokens.json',
    title: 'Access tokens (metadata only)',
    soc2: ['CC6.1', 'CC6.3'],
    iso27001: ['5.17', '5.18', '8.2'],
    gdpr: ['Art. 32(1)(b)'],
  },
  {
    file: 'access/api-keys.json',
    title: 'API keys, signing keys and secret rotations (metadata only)',
    soc2: ['CC6.1'],
    iso27001: ['5.17', '8.24'],
    gdpr: ['Art. 32(1)(b)'],
  },
  {
    file: 'access/authentication.json',
    title: 'Two-factor enforcement, session limits, single sign-on and password settings',
    soc2: ['CC6.1'],
    iso27001: ['5.17', '8.5'],
    gdpr: ['Art. 32(1)(b)'],
  },
  {
    file: 'data-protection/rls.json',
    title: 'Row level security for every table in the exposed schemas',
    soc2: ['CC6.1'],
    iso27001: ['5.15', '8.3'],
    gdpr: ['Art. 32(1)(b)'],
  },
  {
    file: 'data-protection/encryption.json',
    title: 'Encryption in transit (TLS) and of stored secrets (vault) and backups',
    soc2: ['CC6.1', 'CC6.7'],
    iso27001: ['8.24'],
    gdpr: ['Art. 32(1)(a)'],
  },
  {
    file: 'data-protection/backups.json',
    title: 'Backup configuration, the last backup, the last passed restore test and point-in-time recovery',
    soc2: ['A1.2', 'A1.3'],
    iso27001: ['8.13'],
    gdpr: ['Art. 32(1)(b)', 'Art. 32(1)(c)', 'Art. 32(1)(d)'],
  },
  {
    file: 'sentinel/sentinel.json',
    title: 'Sentinel configuration, rule set and feed versions, and events by kind in the period',
    soc2: ['CC6.6', 'CC7.2'],
    iso27001: ['8.16', '8.20'],
    gdpr: ['Art. 32(1)(b)'],
  },
  {
    file: 'changes/migrations.json',
    title: 'Database migrations applied',
    soc2: ['CC8.1'],
    iso27001: ['8.32'],
    gdpr: [],
  },
  {
    file: 'changes/versions.json',
    title: 'BautaBase and PostgreSQL versions, and the versions servers have run',
    soc2: ['CC8.1'],
    iso27001: ['8.32'],
    gdpr: [],
  },
  {
    file: 'changes/settings-changes.json',
    title: 'Configuration and access changes recorded in the audit log in the period',
    soc2: ['CC8.1', 'CC7.2'],
    iso27001: ['8.9', '8.15', '8.32'],
    gdpr: ['Art. 32(1)(b)'],
  },
  {
    file: 'supply-chain/sbom.cdx.json',
    title: 'Software bill of materials of BautaBase’s own dependencies (CycloneDX 1.5)',
    soc2: ['CC7.1'],
    iso27001: ['5.21', '8.8'],
    gdpr: [],
  },
];
