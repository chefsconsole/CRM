import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, ErrorNotice, Notice, TextInput } from '../../components/ui';
import { post, type ApiError } from '../../lib/api';

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null);
    try { setDone((await post('/auth/forgot', { email })).message); } catch (err) { setError(err as ApiError); } finally { setBusy(false); }
  };
  return (
    <div className="auth-shell">
      <form className="auth-card panel panel-pad enter" onSubmit={submit}>
        <div className="stack gap-2"><span className="eyebrow">Account</span><h1>Reset your password</h1><p className="muted">We'll email a link that works for 60 minutes.</p></div>
        <div className="stack gap-4 mt-6">
          <ErrorNotice error={error} />
          {done ? <Notice tone="success">{done}</Notice> : <>
            <TextInput label="Work email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            <Button type="submit" size="lg" block loading={busy}>Send reset link</Button>
          </>}
          <p className="small muted"><Link to="/login">Back to sign in</Link></p>
        </div>
      </form>
    </div>
  );
}

export function ResetPassword() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const token = params.get('token') ?? '';
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null);
    try { await post('/auth/reset', { token, password }); navigate('/login?reset=1', { replace: true }); } catch (err) { setError(err as ApiError); } finally { setBusy(false); }
  };
  return (
    <div className="auth-shell">
      <form className="auth-card panel panel-pad enter" onSubmit={submit}>
        <div className="stack gap-2"><span className="eyebrow">Account</span><h1>Choose a new password</h1><p className="muted">You'll be signed out everywhere and can sign in with the new password.</p></div>
        <div className="stack gap-4 mt-6">
          {!token && <Notice tone="error">This page needs the link from the reset email.</Notice>}
          <ErrorNotice error={error} />
          <TextInput label="New password" type="password" autoComplete="new-password" hint="At least 10 characters, letters and numbers" value={password} onChange={(e) => setPassword(e.target.value)} />
          <TextInput label="Repeat new password" type="password" autoComplete="new-password" error={confirm && confirm !== password ? 'Passwords do not match' : null} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          <Button type="submit" size="lg" block loading={busy} disabled={!token || !password || password !== confirm}>Set new password</Button>
        </div>
      </form>
    </div>
  );
}
