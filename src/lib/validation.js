import { z } from "zod";

export const RegisterSchema = z.object({
  email: z.string().email("must be a valid email address"),
  password: z.string().min(8, "must be at least 8 characters"),
});

export const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1, "password is required"),
});

export const WidgetCreateSchema = z.object({
  type: z.enum(["signup", "cta", "popover"]),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional().default(""),
  fields: z
    .array(
      z.object({
        name: z.string().min(1).max(100),
        label: z.string().min(1).max(200),
        type: z.enum(["text", "email", "textarea"]),
        required: z.boolean().optional().default(false),
      })
    )
    .min(1, "a widget needs at least one field")
    .max(20),
  buttonText: z.string().min(1).max(100).optional().default("Submit"),
  displayOptions: z.record(z.any()).optional().default({}),
});

export const WidgetUpdateSchema = WidgetCreateSchema.partial();

// A submission's shape depends on the widget's own `fields` definition
// (set at widget-creation time, itself already validated above) — so
// this schema only pins down the parts that are always true regardless
// of a specific widget's fields: `data` is an object of string values,
// and it's capped in both key count and total size, which is what
// actually stops an oversized-payload attack rather than trusting a
// single top-level Content-Length check alone.
export const SubmissionSchema = z.object({
  widgetId: z.union([z.string(), z.number()]),
  data: z.record(z.string().max(5000)).refine((obj) => Object.keys(obj).length <= 50, {
    message: "too many fields in submission data",
  }),
  // The honeypot field — present in the payload shape so it validates
  // cleanly either way; src/routes/submissions.js decides what a
  // non-empty value means. See the honeypot section of README.md.
  _hp: z.string().optional().default(""),
});

export function formatZodError(zodError) {
  return zodError.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
}
