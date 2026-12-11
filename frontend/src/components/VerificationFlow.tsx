import { AlertIcon, CheckStrokeIcon } from "./Icons";

export type StepStatus = "pending" | "active" | "done" | "error" | "cancelled";

export interface VerificationStep {
  id: string;
  label: string;
  status: StepStatus;
  ringOnDone?: boolean;
}

interface VerificationFlowProps {
  steps: VerificationStep[];
  progress?: React.ReactNode;
  footer?: React.ReactNode;
}

export function VerificationFlow({
  steps,
  progress,
  footer,
}: VerificationFlowProps) {
  return (
    <div className="cd-verify-flow">
      {progress}
      <ol className="cd-verify-list">
        {steps.map((step) => (
          <li
            key={step.id}
            className={`cd-verify-step cd-verify-step--${step.status}`}
          >
            <span className="cd-verify-icon" aria-hidden="true">
              {step.status === "done" ? (
                <CheckStrokeIcon size={13} withRing={step.ringOnDone} />
              ) : step.status === "error" ? (
                <AlertIcon size={13} />
              ) : (
                <span
                  className={`cd-dot ${
                    step.status === "active"
                      ? "cd-dot--warn cd-dot--pulse"
                      : "cd-dot--neutral"
                  }`}
                />
              )}
            </span>
            <span>{step.label}</span>
          </li>
        ))}
      </ol>
      {footer}
    </div>
  );
}
