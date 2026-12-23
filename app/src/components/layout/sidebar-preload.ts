type SidebarPreloader = (to: string) => void;

let preloader: SidebarPreloader | null = null;

export function registerSidebarPreloader(fn: SidebarPreloader) {
  preloader = fn;
}

export function preloadSidebarForTarget(to: unknown) {
  if (typeof to === "string") preloader?.(to);
}
