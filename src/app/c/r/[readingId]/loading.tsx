import { PassageSkeleton } from "@/components/reading-skeletons";

// Shown while page 1 (the passage) loads: never a "writing questions"
// state, since the passage doesn't wait on them.
export default function ReadingLoading() {
  return <PassageSkeleton />;
}
