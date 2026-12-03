import Image from "next/image"
import Link from "next/link"
import { Activity, BarChart3, ShieldCheck } from "lucide-react"
import { LoginForm } from "@/components/dashboard/login-form"
import { dashboardMetrics } from "@/lib/data"

export function EntryScreen() {
  return (
    <main className="min-h-dvh bg-white text-[#17243a] min-[900px]:grid min-[900px]:grid-cols-[1.18fr_0.82fr]">
      <section aria-labelledby="hero-title" className="relative isolate flex min-h-[360px] flex-col justify-between overflow-hidden bg-[#0c1b31] px-6 py-5 text-white sm:px-10 sm:py-9 min-[900px]:min-h-dvh lg:px-14 lg:py-11 xl:px-[72px]">
        <Image
          src="/images/us-road-background.png"
          alt=""
          fill
          priority
          sizes="(min-width: 1024px) 59vw, 100vw"
          className="-z-20 object-cover object-center opacity-65"
        />
        <div aria-hidden="true" className="absolute inset-0 -z-10 bg-[linear-gradient(90deg,rgba(7,19,36,0.94)_0%,rgba(10,25,46,0.76)_54%,rgba(11,28,50,0.48)_100%),linear-gradient(0deg,rgba(8,20,38,0.86)_0%,transparent_48%,rgba(8,20,38,0.28)_100%)]" />
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden opacity-40">
          <div className="absolute -right-[18%] top-[13%] size-[min(72vw,760px)] rounded-full border border-white/15" />
          <div className="absolute -right-[10%] top-[23%] size-[min(54vw,570px)] rotate-[27deg] border border-white/10" />
          <div className="absolute right-[5%] top-[41%] h-px w-[48%] rotate-[-29deg] bg-gradient-to-r from-transparent via-[#b6c6d7]/45 to-transparent" />
          <div className="absolute right-[10%] top-[56%] h-px w-[37%] rotate-[-29deg] bg-gradient-to-r from-transparent via-[#b6c6d7]/30 to-transparent" />
          <div className="absolute right-[17%] top-[31%] size-2 rounded-full bg-[#e2b46c] shadow-[0_0_22px_8px_rgba(226,180,108,0.22)]" />
        </div>

        <Link href="/" aria-label="US Accidents Analytics home" className="relative z-10 inline-flex w-fit items-center gap-3 rounded-md outline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white">
          <span className="flex size-10 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-[#f1c879] backdrop-blur-sm"><Activity className="size-5" /></span>
          <span className="leading-tight"><span className="block text-[11px] font-bold tracking-[0.17em]">US ACCIDENTS</span><span className="mt-1 block text-[9px] font-medium tracking-[0.22em] text-white/60">ANALYTICS</span></span>
        </Link>

        <div className="relative z-10 my-8 max-w-[620px] min-[900px]:my-0 min-[900px]:-translate-y-2">
          <div className="mb-5 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.2em] text-[#e6c078]"><span className="size-1.5 rounded-full bg-[#e6c078]" /> National road safety intelligence</div>
          <h1 id="hero-title" className="max-w-[620px] text-[clamp(2.25rem,5.4vw,5rem)] font-semibold leading-[1.02] tracking-[-0.055em] text-white">A clearer view of the roads we share.</h1>
          <p className="mt-5 hidden max-w-[480px] text-[14px] leading-7 text-[#d0d9e5]/80 sm:block sm:text-[15px]">Turn a nationwide accident snapshot into a more informed perspective on road safety.</p>
        </div>

        <div className="relative z-10 flex flex-wrap items-center gap-3 border-t border-white/15 pt-4 sm:gap-4 sm:pt-6">
          <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[0.07] px-3 py-1.5 text-[10px] font-medium text-white/80 backdrop-blur-sm"><ShieldCheck className="size-3.5 text-[#9fceba]" />Validated snapshot</span>
          <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[0.07] px-3 py-1.5 text-[10px] font-medium text-white/80 backdrop-blur-sm"><BarChart3 className="size-3.5 text-[#a6c7ed]" />{dashboardMetrics.period}</span>
          <span className="hidden text-[10px] text-white/45 sm:inline">Executive information system</span>
        </div>
      </section>

      <section aria-labelledby="entry-title" className="flex min-h-[480px] flex-col justify-between px-6 py-9 sm:px-10 sm:py-12 min-[900px]:min-h-dvh min-[900px]:py-4 lg:px-12 xl:px-[76px]">
        <div className="hidden items-center justify-end gap-2 text-[10px] font-medium text-[#8c99ab] lg:flex"><span className="size-1.5 rounded-full bg-[#4baa82]" /> Preview workspace</div>
        <div className="mx-auto w-full max-w-[400px] py-8 lg:py-10 min-[900px]:py-0">
          <span className="inline-flex items-center gap-2 rounded-full border border-[#e6ebf2] bg-[#f8fafc] px-3 py-1.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-[#6d7d93]"><span className="size-1.5 rounded-full bg-[#5089ce]" />Executive information system</span>
          <h2 id="entry-title" className="mt-6 text-[30px] font-semibold leading-tight tracking-[-0.045em] text-[#17243a] sm:text-[34px] min-[900px]:mt-3">Sign in</h2>
          <p className="mt-2 max-w-[360px] text-[13px] leading-6 text-[#738198] min-[900px]:mt-1">Use your account details to continue.</p>

          <LoginForm />
        </div>
        <div className="mx-auto flex w-full max-w-[400px] items-center justify-between border-t border-[#edf0f4] pt-4 text-[9px] text-[#a2adba] min-[900px]:pt-2"><span>US Accidents Analytics</span><span>Data coverage: {dashboardMetrics.datasetColumns} fields</span></div>
      </section>
    </main>
  )
}
