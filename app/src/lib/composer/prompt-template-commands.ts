import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { CommandOption } from "@/components/channels/composer";
import {
  formatTemplateCommandDescription,
  parseTemplateVariables,
} from "./prompt-templates";
import { type PromptTemplate, promptTemplatesQueryOptions } from "./queries";

/**
 * Maps saved personal prompt templates into `/` slash menu `CommandOption` items:
 * - Variable-free templates use `kind: "prompt"` to expand directly into editable composer text.
 * - Templates containing `{{variable}}` placeholders use `kind: "action"` to open the floating
 *   variable-fill popover in the active composer before inserting resolved text.
 */
export function mapPromptTemplatesToCommands(
  templates: readonly PromptTemplate[],
): CommandOption[] {
  return templates.map((template) => {
    const variables = parseTemplateVariables(template.content);
    const description = formatTemplateCommandDescription(template);
    if (variables.length === 0) {
      return {
        id: `template:${template.id}`,
        name: template.slug,
        description,
        kind: "prompt" as const,
        prompt: template.content,
      };
    }
    return {
      id: `template:${template.id}`,
      name: template.slug,
      description,
      kind: "action" as const,
      run: (ctx) => {
        ctx?.openPromptTemplate?.({
          id: template.id,
          slug: template.slug,
          title: template.title,
          description: template.description,
          content: template.content,
        });
      },
    };
  });
}

/**
 * Personal prompt templates as `/` menu commands for active chat and new-channel composers.
 */
export function usePromptTemplateCommands(): CommandOption[] {
  const { data } = useQuery(promptTemplatesQueryOptions());
  return useMemo(() => mapPromptTemplatesToCommands(data ?? []), [data]);
}
