import { Noto_Serif } from "next/font/google";
import { cn } from "@/lib/utils";

const notoSerif = Noto_Serif({ subsets: ["latin"], weight: ["700"], display: "swap" });

/** Brand wordmark, same as the portfolio launch-kit page. */
export function Wordmark({ className }: { className?: string }) {
  return <span className={cn(notoSerif.className, "text-[20px] leading-none font-bold tracking-[-0.025em]", className)}>Hahn Media</span>;
}
