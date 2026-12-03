"use client"

import { useState, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { ArrowRight, Eye, EyeOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { supabase } from "@/lib/supabase/client"

export function LoginForm() {
  const router = useRouter()
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)

  const usernameMissing = submitted && !username.trim()
  const passwordMissing = submitted && password.length === 0
  const hasMissingFields = usernameMissing || passwordMissing

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    setAuthError(null)

    if (!username.trim() || password.length === 0) {
      return
    }

    setIsSubmitting(true)

    try {
      const { error } = await supabase.auth.signInWithPassword({
        email: username.trim(),
        password,
      })

      if (error) {
        setAuthError("Sign-in failed. Check your email and password.")
        return
      }

      router.replace("/dashboard")
      router.refresh()
    } catch {
      setAuthError("Unable to reach Supabase Auth. Please try again.")
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <form className="mt-5 min-[900px]:mt-3" onSubmit={handleSubmit} noValidate>
      <FieldGroup className="gap-2">
        <Field data-invalid={usernameMissing || undefined}>
          <FieldLabel htmlFor="login-username" className="text-xs font-semibold text-[#53647c]">Email</FieldLabel>
          <Input
            id="login-username"
            name="email"
            type="email"
            autoComplete="email"
            placeholder="Enter your email"
            value={username}
            onChange={(event) => {
              setUsername(event.target.value)
              setAuthError(null)
            }}
            aria-invalid={usernameMissing || undefined}
            aria-describedby={hasMissingFields ? "login-error" : authError ? "login-auth-error" : undefined}
            className="h-10 rounded-xl px-3"
          />
        </Field>

        <Field data-invalid={passwordMissing || undefined}>
          <FieldLabel htmlFor="login-password" className="text-xs font-semibold text-[#53647c]">Password</FieldLabel>
          <div className="relative">
            <Input
              id="login-password"
              name="password"
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              placeholder="Enter your password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value)
                setAuthError(null)
              }}
              aria-invalid={passwordMissing || undefined}
              aria-describedby={hasMissingFields ? "login-error" : authError ? "login-auth-error" : undefined}
              className="h-10 rounded-xl px-3 pr-12"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={showPassword ? "Hide password" : "Show password"}
              aria-pressed={showPassword}
              onClick={() => setShowPassword((visible) => !visible)}
              className="absolute right-1 top-1/2 -translate-y-1/2"
            >
              {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
            </Button>
          </div>
        </Field>
        {hasMissingFields && <FieldError id="login-error">Both fields are required.</FieldError>}
        {authError && <FieldError id="login-auth-error" role="alert">{authError}</FieldError>}

        <Field orientation="horizontal" className="items-center gap-2">
          <Checkbox id="remember-me" className="border-[#94a3b8] bg-white" />
          <FieldLabel htmlFor="remember-me" className="text-xs font-medium text-[#61718a]">Remember Me</FieldLabel>
        </Field>
      </FieldGroup>

      <Button type="submit" variant="brand" size="lg" className="mt-4 h-10 w-full rounded-xl" disabled={isSubmitting}>
        {isSubmitting ? "Signing in…" : "Sign In"}<ArrowRight data-icon="inline-end" />
      </Button>

    </form>
  )
}
