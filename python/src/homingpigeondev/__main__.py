"""python -m homingpigeondev send | status | verify | schedule | watch | scheduled | cancel"""

import json
import sys

from . import HomingPigeonError, cancel, list_scheduled, schedule, send, status, verify, watch

USAGE = """usage:
  python -m homingpigeondev verify +15551234567          text a six-digit code to your own phone
  python -m homingpigeondev verify +15551234567 123456   finish, and save the key on this machine
  python -m homingpigeondev send "Backup failed."        text yourself
  python -m homingpigeondev status                       messages left and the last send
  python -m homingpigeondev schedule "Stretch." --cron "0 8 * * 1-5" [--timezone America/New_York]
  python -m homingpigeondev schedule "Dentist." --at 2027-01-08T09:00
  python -m homingpigeondev watch URL "Back in stock" --not-contains "sold out"
        conditions: --contains, --not-contains, --above N, --below N, --equals X, --changed
        options: --path properties.periods[*].shortForecast, --every 60, --once
  python -m homingpigeondev scheduled                    your schedules and watches
  python -m homingpigeondev cancel sch_...|wch_...       cancel one
Schedules and watches run on Homing Pigeon's server, so this computer can be off."""

_SWITCHES = {"--changed", "--once"}


def _split(args):
    words, flags = [], {}
    i = 0
    while i < len(args):
        a = args[i]
        if a in _SWITCHES:
            flags[a[2:]] = True
        elif a.startswith("--") and i + 1 < len(args):
            flags[a[2:]] = args[i + 1]
            i += 1
        else:
            words.append(a)
        i += 1
    return words, flags


def _number(value):
    return float(value) if value is not None else None


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    command = args[0] if args else None
    try:
        if len(args) >= 2 and command == "send":
            send(" ".join(args[1:]))
            print("Sent.")
        elif args == ["status"]:
            print(json.dumps(status(), indent=2))
        elif len(args) in (2, 3) and command == "verify":
            result = verify(*args[1:])
            if result.get("api_key"):
                print(f"Verified {result.get('phone', '')}. The key is saved, so send() works on this machine.")
            else:
                print(f"Code sent to {result.get('phone', 'your phone')}. Run verify again with the number and the code.")
        elif command == "schedule":
            words, flags = _split(args[1:])
            if not words or not (flags.get("at") or flags.get("cron")):
                print(USAGE, file=sys.stderr)
                return 2
            r = schedule(" ".join(words), at=flags.get("at"), cron=flags.get("cron"), timezone=flags.get("timezone"))
            print(f"Scheduled {r.get('id')}. {'Next' if r.get('cron') else 'It sends'}: {r.get('next_run_local')}.")
        elif command == "watch":
            words, flags = _split(args[1:])
            if len(words) < 2:
                print(USAGE, file=sys.stderr)
                return 2
            every = flags.get("every")
            r = watch(
                words[0], " ".join(words[1:]), path=flags.get("path"), contains=flags.get("contains"),
                not_contains=flags.get("not-contains"), above=_number(flags.get("above")), below=_number(flags.get("below")),
                equals=flags.get("equals"), changed=bool(flags.get("changed")), every_minutes=int(every) if every else None,
                once=bool(flags.get("once")),
            )
            note = " The condition is already true, so it texted you now." if r.get("texted_now") else ""
            print(f"Watching {r.get('id')}. Current value: {r.get('current_value') or '(none)'}.{note}")
        elif args == ["scheduled"]:
            print(json.dumps(list_scheduled(), indent=2))
        elif len(args) == 2 and command == "cancel":
            print(f"Cancelled {cancel(args[1]).get('id')}.")
        else:
            print(USAGE, file=sys.stderr)
            return 2
    except HomingPigeonError as err:
        print(f"Error ({err.code}): {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
