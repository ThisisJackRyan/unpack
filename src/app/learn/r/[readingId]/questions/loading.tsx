import { QuestionsSkeleton } from "@/components/reading-skeletons";

// Shown while page 2 (the questions) loads. Its render only reads what is
// saved, so this is short; a set still being written shows its own
// "Writing your questions…" on the page.
export default function QuestionsLoading() {
  return <QuestionsSkeleton />;
}
