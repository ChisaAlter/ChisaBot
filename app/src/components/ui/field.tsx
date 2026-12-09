import { Field as FieldPrimitive } from "@base-ui/react/field";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { createContext, useContext, useMemo } from "react";

import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

const InsideFieldContext = createContext(false);

function FieldGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="field-group"
      className={cn(
        "group/field-group @container/field-group flex w-full flex-col gap-5 data-[slot=checkbox-group]:gap-3 *:data-[slot=field-group]:gap-4",
        className,
      )}
      {...props}
    />
  );
}

const fieldVariants = cva(
  "group/field flex w-full gap-2 data-invalid:text-destructive data-[invalid=true]:text-destructive",
  {
    variants: {
      orientation: {
        vertical: "flex-col *:w-full [&>.sr-only]:w-auto",
        horizontal:
          "flex-row items-center has-[>[data-slot=field-content]]:items-start *:data-[slot=field-label]:flex-auto has-[>[data-slot=field-content]]:[&>[role=checkbox],[role=radio]]:mt-px",
        responsive:
          "flex-col *:w-full @md/field-group:flex-row @md/field-group:items-center @md/field-group:*:w-auto @md/field-group:has-[>[data-slot=field-content]]:items-start @md/field-group:*:data-[slot=field-label]:flex-auto [&>.sr-only]:w-auto @md/field-group:has-[>[data-slot=field-content]]:[&>[role=checkbox],[role=radio]]:mt-px",
      },
    },
    defaultVariants: {
      orientation: "vertical",
    },
  },
);

type FieldProps = Omit<FieldPrimitive.Root.Props, "className"> &
  VariantProps<typeof fieldVariants> & {
    className?: string;
    "data-invalid"?: boolean | "true" | "false" | "";
  };

function Field({
  className,
  orientation = "vertical",
  invalid,
  "data-invalid": dataInvalid,
  ...props
}: FieldProps) {
  const isInvalid =
    invalid ??
    (dataInvalid === true || dataInvalid === "true" || dataInvalid === "");

  return (
    <InsideFieldContext.Provider value={true}>
      <FieldPrimitive.Root
        data-invalid={isInvalid ? "true" : undefined}
        data-orientation={orientation}
        data-slot="field"
        invalid={isInvalid ? true : undefined}
        className={cn(fieldVariants({ orientation }), className)}
        {...props}
      />
    </InsideFieldContext.Provider>
  );
}

const fieldLabelClasses =
  "group/field-label peer/field-label flex w-fit items-center gap-2 text-xs leading-snug font-medium select-none group-data-[disabled=true]/field:pointer-events-none group-data-[disabled=true]/field:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50 has-data-checked:border-primary/30 has-data-checked:bg-primary/5 has-[>[data-slot=field]]:rounded-lg has-[>[data-slot=field]]:border *:data-[slot=field]:p-2.5 dark:has-data-checked:border-primary/20 dark:has-data-checked:bg-primary/10 has-[>[data-slot=field]]:w-full has-[>[data-slot=field]]:flex-col";

function FieldLabel({
  className,
  ...props
}: Omit<FieldPrimitive.Label.Props, "className"> & { className?: string }) {
  const insideField = useContext(InsideFieldContext);

  if (!insideField) {
    return (
      <Label
        data-slot="field-label"
        className={cn(fieldLabelClasses, className)}
        {...(props as React.ComponentProps<typeof Label>)}
      />
    );
  }

  return (
    <FieldPrimitive.Label
      data-slot="field-label"
      className={cn(fieldLabelClasses, className)}
      {...props}
    />
  );
}

const fieldDescriptionClasses =
  "text-left text-sm leading-normal font-normal text-muted-foreground [[data-slot=field]:has([data-orientation=horizontal])_&]:text-balance [[data-variant=legend]+&]:-mt-1.5 last:mt-0 nth-last-2:-mt-1 [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary";

function FieldDescription({
  className,
  ...props
}: Omit<FieldPrimitive.Description.Props, "className"> & {
  className?: string;
}) {
  const insideField = useContext(InsideFieldContext);

  if (!insideField) {
    return (
      <p
        data-slot="field-description"
        className={cn(fieldDescriptionClasses, className)}
        {...(props as React.ComponentProps<"p">)}
      />
    );
  }

  return (
    <FieldPrimitive.Description
      data-slot="field-description"
      className={cn(fieldDescriptionClasses, className)}
      {...props}
    />
  );
}

function FieldError({
  className,
  children,
  errors,
  match,
  ...props
}: Omit<FieldPrimitive.Error.Props, "className"> & {
  className?: string;
  errors?: Array<{ message?: string } | undefined>;
}) {
  const insideField = useContext(InsideFieldContext);

  const content = useMemo(() => {
    if (children) {
      return children;
    }

    if (!errors?.length) {
      return null;
    }

    const uniqueErrors = [
      ...new Map(errors.map((error) => [error?.message, error])).values(),
    ];

    if (uniqueErrors?.length === 1) {
      return uniqueErrors[0]?.message;
    }

    return (
      <ul className="ml-4 flex list-disc flex-col gap-1">
        {uniqueErrors.map(
          (error) =>
            error?.message && <li key={error.message}>{error.message}</li>,
        )}
      </ul>
    );
  }, [children, errors]);

  if (!content) {
    return null;
  }

  if (!insideField) {
    return (
      <div
        role="alert"
        data-slot="field-error"
        className={cn("text-sm font-normal text-destructive", className)}
        {...(props as React.ComponentProps<"div">)}
      >
        {content}
      </div>
    );
  }

  return (
    <FieldPrimitive.Error
      match={match ?? true}
      role="alert"
      data-slot="field-error"
      className={cn("text-sm font-normal text-destructive", className)}
      {...props}
    >
      {content}
    </FieldPrimitive.Error>
  );
}

export {
  Field,
  FieldLabel,
  FieldDescription,
  FieldError,
  FieldGroup,
};
