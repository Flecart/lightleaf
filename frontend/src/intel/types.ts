/** What the index knows about one source file (see scan.ts, typst.ts and bib.ts). */
import type { BibFile } from './bib';
import type { EmbeddedFile } from './mask';

export interface Span {
  from: number;
  to: number;
}

export type LabelKind = 'section' | 'equation' | 'figure' | 'table' | 'theorem' | 'listing' | 'algorithm' | 'item' | 'text';

export interface Label extends Span {
  name: string;
  kind: LabelKind;
  /** Heading, caption, theorem title or equation source around the label. */
  context: string;
  /** The enclosing environment (or heading), for previews. */
  scope?: Span & { env: string };
  /** Inside `\if…\fi`: may be defined twice on purpose. */
  conditional: boolean;
}

export interface Use extends Span {
  name: string;
  /** Command name without the backslash. */
  cmd: string;
}

export type ArgSpec = 'm' | 'o' | 's';

export interface CommandDef extends Span {
  name: string;
  args: ArgSpec[];
  /** Replacement text, where the definition is a plain macro. */
  body: string | null;
  /** Usable as a KaTeX macro (`#1`-style body, no optional arguments). */
  math: boolean;
  /** The whole definition. */
  def: Span;
}

export interface EnvDef extends Span {
  name: string;
  args: ArgSpec[];
  /** Printed title of a theorem-like environment. */
  title: string | null;
  def: Span;
}

export interface Heading extends Span {
  level: number;
  title: string;
}

export type IncludeKind = 'tex' | 'bib' | 'graphics' | 'asset' | 'package' | 'class' | 'bibstyle';

export interface Include extends Span {
  kind: IncludeKind;
  /** The path as written. */
  target: string;
  cmd: string;
  /** Folder of `\import{dir}{file}`. */
  dir?: string;
  /** The path contains a macro, so it cannot be resolved. */
  dynamic: boolean;
  /** In a conditional or next to `\IfFileExists`: absence is fine. */
  conditional: boolean;
}

export interface MathRegion extends Span {
  innerFrom: number;
  innerTo: number;
  display: boolean;
  /** Environment name when the region is one. */
  env: string | null;
}

export interface EnvRegion extends Span {
  name: string;
}

export interface RawProblem extends Span {
  code: string;
  message: string;
  severity: 'error' | 'warning' | 'info';
}

export interface FileScan {
  path: string;
  kind: 'latex' | 'typst' | 'bib';
  text: string;
  /** LaTeX: `text` with comments, verbatim material and URLs blanked (same length). */
  masked: string;
  labels: Label[];
  refs: Use[];
  cites: Use[];
  /** `\bibitem` and `.bbl` entries. */
  bibItems: (Use & { text: string })[];
  commands: CommandDef[];
  envs: EnvDef[];
  headings: Heading[];
  includes: Include[];
  graphicsPaths: string[];
  maths: MathRegion[];
  /** Environments that hide or reinterpret text (TikZ and the like), for the style checks. */
  drawings: Span[];
  /** Bodies of macro definitions. */
  definitions: Span[];
  /** Offset of `\begin{document}` after the tag, 0 without one. */
  bodyFrom: number;
  documentClass: { name: string; options: string } | null;
  /** Label prefixes of `\newtcbtheorem`, whose labels are not visible in the source. */
  labelPrefixes: string[];
  /** `\externaldocument`: labels come from another document. */
  externalLabels: boolean;
  /** Verbatim-like environments the file defines. */
  verbatimEnvs: string[];
  embedded: EmbeddedFile[];
  bib: BibFile | null;
  /** Unbalanced environments and braces. */
  problems: RawProblem[];
}

export function emptyScan(path: string, kind: FileScan['kind'], text: string): FileScan {
  return {
    path, kind, text, masked: text,
    labels: [], refs: [], cites: [], bibItems: [], commands: [], envs: [], headings: [], includes: [], graphicsPaths: [],
    maths: [], drawings: [], definitions: [], bodyFrom: 0, documentClass: null, labelPrefixes: [], externalLabels: false,
    verbatimEnvs: [], embedded: [], bib: null, problems: [],
  };
}
