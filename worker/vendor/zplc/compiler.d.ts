// The subset of @zplc/compiler's API used by the Worker.
type VarBlock = { variables: { name: string; section: string }[] };
export function parse(source: string): {
  globalVars: VarBlock[];
  programs: { varBlocks: VarBlock[] }[];
  functionBlocks: { name: string; locals: VarBlock["variables"] }[];
  typeDefinitions: Array<
    | { kind: "EnumDecl"; name: string; baseType: string; values: { name: string; value: number }[] }
    | { kind: "StructDecl" }
  >;
};
export type ArrayType = {
  kind: "ArrayType";
  dimensions: { lowerBound: number; upperBound: number }[];
  elementType: string;
};

export type DebugVariable = {
  addr: number;
  region: "IPI" | "OPI" | "WORK" | "RETAIN";
  type: string | ArrayType;
  size: number;
  bitOffset?: number;
  declarationLine?: number;
  children?: Record<string, { offset: number; type: string; size: number }>;
};

export type DebugMap = {
  programName: string;
  pou: Record<string, {
    vars: Record<string, DebugVariable>;
    sourceMap?: { pc: number; length: number; line: number; column?: number }[];
  }>;
};

export function compileToBinary(source: string, options?: { generateDebugMap?: boolean }): {
  zplcFile: Uint8Array;
  codeSize: number;
  debugMap?: DebugMap;
  warnings: { code: string; line: number; column: number; message: string }[];
};
