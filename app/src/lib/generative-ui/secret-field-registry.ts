import { createContext } from "react";

export type SecretFieldHandle = {
  get: () => string;
  clear: () => void;
};

/**
 * 每张 JsonRenderSurface 一个注册表：只存非受控 DOM input 的读写句柄，
 * 绝不把明文写进 React state 或 json-render store。
 */
export class SecretFieldRegistry {
  private readonly handles = new Map<string, SecretFieldHandle>();

  register(fieldId: string, handle: SecretFieldHandle): () => void {
    this.handles.set(fieldId, handle);
    return () => {
      if (this.handles.get(fieldId) === handle) {
        handle.clear();
        this.handles.delete(fieldId);
      }
    };
  }

  entries(): Array<[string, SecretFieldHandle]> {
    return [...this.handles.entries()];
  }

  clearAll(): void {
    for (const handle of this.handles.values()) handle.clear();
  }

  get size(): number {
    return this.handles.size;
  }
}

export const SecretFieldRegistryContext =
  createContext<SecretFieldRegistry | null>(null);
