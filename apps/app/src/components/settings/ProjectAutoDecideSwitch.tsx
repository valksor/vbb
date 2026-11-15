import { Switch } from "@bb/shared-ui/switch";
import { useUpdateProject } from "@/hooks/mutations/project-mutations";

export const AUTO_DECIDE_LABEL = "Auto-decide questions";
export const AUTO_DECIDE_DESCRIPTION =
  "When off, questions in this project wait for you; auto-decide does not answer them.";

interface ProjectAutoDecideSwitchProps {
  projectId: string;
  checked: boolean;
}

export function ProjectAutoDecideSwitch({
  projectId,
  checked,
}: ProjectAutoDecideSwitchProps) {
  const updateProject = useUpdateProject();
  return (
    <Switch
      checked={checked}
      disabled={updateProject.isPending}
      onCheckedChange={(autoDecide) =>
        updateProject.mutate({ id: projectId, autoDecide })
      }
      aria-label={AUTO_DECIDE_LABEL}
    />
  );
}
