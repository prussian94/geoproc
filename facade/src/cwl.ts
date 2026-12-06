import type { CwlDescriptor, CwlParameter, ProcessRecord } from './types.js';

/** CWL type → OGC API Processes JSON-schema fragment (P2: descriptions are generated, never authored). */
function cwlTypeToSchema(param: CwlParameter): Record<string, unknown> {
  const base = param.type.replace(/\?$/, '');
  switch (base) {
    case 'int':
    case 'long':
      return { type: 'integer' };
    case 'float':
    case 'double':
      return { type: 'number' };
    case 'boolean':
      return { type: 'boolean' };
    case 'File':
      return { type: 'string', format: 'uri' };
    default:
      return { type: 'string' };
  }
}

function ioEntries(params: Record<string, CwlParameter>) {
  return Object.fromEntries(
    Object.entries(params).map(([key, p]) => [
      key,
      {
        title: p.label ?? key,
        description: p.doc,
        schema: { ...cwlTypeToSchema(p), ...(p.default !== undefined ? { default: p.default } : {}) },
        minOccurs: p.type.endsWith('?') || p.default !== undefined ? 0 : 1,
        maxOccurs: 1,
      },
    ]),
  );
}

export function toProcessSummary(rec: ProcessRecord, baseUrl: string) {
  const d: CwlDescriptor = rec.descriptor;
  return {
    id: rec.processId,
    version: rec.version,
    title: d.label ?? rec.processId,
    description: d.doc,
    // Lambda-class: sync by default, async on Prefer: respond-async (app.ts). Containers: async only.
    jobControlOptions: rec.substrate === 'lambda' ? ['sync-execute', 'async-execute'] : ['async-execute'],
    outputTransmission: ['value'],
    links: [
      {
        href: `${baseUrl}/processes/${rec.processId}`,
        rel: 'self',
        type: 'application/json',
      },
    ],
  };
}

export function toProcessDescription(rec: ProcessRecord, baseUrl: string) {
  return {
    ...toProcessSummary(rec, baseUrl),
    inputs: ioEntries(rec.descriptor.inputs),
    outputs: Object.fromEntries(
      Object.entries(rec.descriptor.outputs).map(([key, p]) => [
        key,
        { title: p.label ?? key, description: p.doc, schema: cwlTypeToSchema(p) },
      ]),
    ),
    // Platform extension (vendor-prefixed, ignored by OGC clients): provenance shown by the web UI.
    'x-geoproc': {
      substrate: rec.substrate,
      imageDigest: rec.imageDigest,
      imageRef: rec.imageRef,
      lambdaFunction: rec.substrate === 'lambda' ? rec.lambdaFunction : undefined,
      deployedAt: rec.createdAt,
      // UI hints declared by the package author (CWL hints, `geoproc:UiHints`): widgets, groups, result
      // headlines and legends. The web UI renders any hinted process generically (P2: no per-process UI code).
      ui: rec.descriptor.hints?.['geoproc:UiHints'],
    },
  };
}
