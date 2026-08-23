import { Studio } from "@/components/studio/Studio";

export default async function StudioPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  return <Studio projectId={projectId} />;
}
