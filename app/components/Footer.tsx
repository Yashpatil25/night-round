const A = 'underline underline-offset-2 hover:text-slate-900';

/** Credits & licences (CLAUDE.md R9), on every page. */
export default function Footer() {
  return (
    <footer className="border-t border-slate-200 bg-white text-xs text-slate-600">
      <div className="mx-auto max-w-6xl space-y-1 px-4 py-4">
        <p>
          Shelters and nightly occupancy: <a className={A} href="https://delhishelterboard.in/occupancy-report/">DUSIB</a>. Free beds are
          estimated from DUSIB’s last nightly report, never live. Reports in replays are synthetic.
        </p>
        <p>
          Weather data by <a className={A} href="https://open-meteo.com/">Open-Meteo.com</a>, licensed under{' '}
          <a className={A} href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>. Map data ©{' '}
          <a className={A} href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, licensed under the{' '}
          <a className={A} href="https://opendatacommons.org/licenses/odbl/">ODbL</a>. Routing by Amazon Location Service, © HERE.
        </p>
        <p>Not a medical tool. Injured or not responding: call 112.</p>
      </div>
    </footer>
  );
}
