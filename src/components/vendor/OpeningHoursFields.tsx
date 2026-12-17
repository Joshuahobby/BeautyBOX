"use client";

import { DAY_LABEL, DAYS, HOURS_PRESETS, type CustomHoursForm, type Day, type DayForm, type HoursChoice } from "@/lib/weekly-hours";
import styles from "./Vendor.module.css";

const CHOICES: { value: HoursChoice; label: string }[] = [
  { value: "MON_SAT", label: HOURS_PRESETS.MON_SAT.label },
  { value: "EVERY_DAY", label: HOURS_PRESETS.EVERY_DAY.label },
  { value: "CUSTOM", label: "Custom hours" },
];

/** When riders can collect: one tap for the usual Kigali weeks, or day by day. */
export function OpeningHoursFields({
  choice,
  custom,
  errors,
  onChoice,
  onCustom,
}: {
  choice: HoursChoice | "";
  custom: CustomHoursForm;
  errors: Record<string, string>;
  onChoice: (choice: HoursChoice) => void;
  onCustom: (custom: CustomHoursForm) => void;
}) {
  const change = (day: Day, part: Partial<DayForm>) => onCustom({ ...custom, [day]: { ...custom[day], ...part } });
  // The error belongs to the choice: the group and each option name it, so the option that gets the cursor reads it out.
  const hoursError = errors.hours ? "sell-hours-error" : undefined;
  return (
    <fieldset className={styles.fieldset} aria-describedby={hoursError}>
      <legend className={styles.legend}>When riders can collect</legend>
      {CHOICES.map((item, index) => (
        <label key={item.value} className={styles.choice}>
          {/* ARIA 1.2 no longer lists aria-invalid for a radio, but screen readers announce it on the focused
              option, and the error is also tied to it by aria-describedby (M1 final review N5). */}
          {/* eslint-disable-next-line jsx-a11y/role-supports-aria-props */}
          <input
            type="radio"
            name="hours"
            id={index === 0 ? "sell-hours" : undefined}
            checked={choice === item.value}
            onChange={() => onChoice(item.value)}
            aria-invalid={hoursError ? true : undefined}
            aria-describedby={hoursError}
          />
          <span>{item.label}</span>
        </label>
      ))}
      {errors.hours ? <p id="sell-hours-error" role="alert" className="label-text u-danger">{errors.hours}</p> : null}
      {choice === "CUSTOM" ? (
        <ul className={styles.docList}>
          {DAYS.map((day) => {
            const value = custom[day];
            const error = errors[`hours-${day}`];
            const errorId = `sell-hours-${day}-error`;
            return (
              <li key={day} className={styles.hoursDay}>
                <label className={styles.choice}>
                  <input type="checkbox" checked={value.open} onChange={(e) => change(day, { open: e.target.checked })} />
                  <span>{DAY_LABEL[day]}</span>
                </label>
                {value.open ? (
                  <div className={styles.hoursTimes}>
                    {(["opens", "closes"] as const).map((part) => (
                      <label key={part} className={styles.field}>
                        <span className="label-text u-w-500">
                          <span className="visually-hidden">{DAY_LABEL[day]} </span>
                          {part === "opens" ? "Opens" : "Closes"}
                        </span>
                        <input
                          type="time"
                          className={styles.select}
                          id={part === "opens" ? `sell-hours-${day}` : undefined}
                          value={value[part]}
                          onChange={(e) => change(day, { [part]: e.target.value })}
                          aria-invalid={error ? true : undefined}
                          aria-describedby={error ? errorId : undefined}
                        />
                      </label>
                    ))}
                  </div>
                ) : (
                  <p className={styles.lead}>Closed</p>
                )}
                {error ? <p id={errorId} role="alert" className="label-text u-danger">{error}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </fieldset>
  );
}
