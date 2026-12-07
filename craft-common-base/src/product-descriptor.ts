/**
 * The canonical ProductDescriptor: one product name drives every release table.
 *
 * A ProductDescriptor describes a *distribution* surface, not a runtime
 * capability. Capabilities become tools only after activation and policy; a
 * product is an installable bundle. Keeping these two catalogs separate is what
 * prevents a new internal kernel from becoming a public install surface.
 */
export interface ProductDescriptor {
  readonly name: string;
  readonly surface: string;
  readonly category: "Productivity" | "Developer Tools";
  readonly external_marketplace: boolean;
  readonly hookMember?: "context" | "knowledge" | "memory" | "experience";
  /** Source-only products are skill/command packs with no compiled bundle. */
  readonly source_only?: boolean;
  readonly version?: string;
}
