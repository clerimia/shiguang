import type { ArtifactRef } from "@shiguang/shared";
import type { ComponentProps } from "react";
import { Link } from "react-router-dom";
import { artifactPath } from "@/features/artifacts";

type ArtifactLinkProps = Omit<ComponentProps<typeof Link>, "to" | "state"> & {
  targetRevision: ArtifactRef | string;
};

export const ArtifactLink = ({ targetRevision, ...props }: ArtifactLinkProps) => (
  <Link
    {...props}
    to={
      typeof targetRevision === "string"
        ? artifactPath(targetRevision)
        : artifactPath(targetRevision.artifact_id, targetRevision.version)
    }
    state={{ fromArtifactSource: true }}
  />
);
