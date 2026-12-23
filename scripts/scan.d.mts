export type ScanFinding = {
  severity: "must" | "can-stay";
  rule: string;
  file: string;
  line: number;
  message: string;
};

export type ScanResult = {
  mustFix: ScanFinding[];
  canStay: ScanFinding[];
  scanned: string[];
};

export function redactSecret(value: string): string;

export function scanRepo(options: {
  root: string;
  files: string[];
  extraPatterns?: Array<{ pattern: RegExp; source: string }>;
  checkRootFiles?: boolean;
}): ScanResult;
