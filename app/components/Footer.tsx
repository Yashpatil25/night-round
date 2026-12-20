import { Logo } from './Nav';

const A = 'underline decoration-slate-500 underline-offset-2 hover:text-white';

/** Credits & licences (CLAUDE.md R9), on every page. */
export default function Footer() {
  return (
    <footer className="mt-12 bg-ink text-xs text-slate-400">
      <div className="mx-auto grid max-w-6xl gap-6 px-4 py-8 sm:grid-cols-[auto_1fr]">
        <div className="flex items-start gap-2.5 text-sm font-semibold text-white">
          <Logo className="h-6 w-6" /> Night Round
        </div>
        <div className="space-y-1.5 leading-relaxed">
          <p>
            Shelters and nightly occupancy: <a className={A} href="https://delhishelterboard.in/occupancy-report/">DUSIB</a>. Free beds are
            estimated from DUSIB’s last nightly report, never live. Reports in replays are synthetic.
          </p>
          <p>
            Weather data by <a className={A} href="https://open-meteo.com/">Open-Meteo.com</a>, licensed under{' '}
            <a className={A} href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>. Map data ©{' '}
            <a className={A} href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, licensed under the{' '}
            <a className={A} href="https://opendatacommons.org/licenses/odbl/">ODbL</a>. Routing by Amazon Location Service, © HERE.
            Font: Figtree (<a className={A} href="https://openfontlicense.org/">SIL Open Font License</a>).
          </p>
          <p className="font-medium text-slate-300">Not a medical tool. Injured or not responding: call 112.</p>
        </div>
      </div>
    </footer>
  );
}
