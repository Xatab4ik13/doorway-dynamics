// Скрытое поле-ловушка для роботов: люди его не видят и не заполняют.
// Сервер отбрасывает заявку, если поле пришло непустым.
export const HONEYPOT_NAME = "fax";

export const readHoneypot = (form: HTMLFormElement): string =>
  String(new FormData(form).get(HONEYPOT_NAME) ?? "");

const HoneypotField = () => (
  <div aria-hidden="true" style={{ position: "absolute", left: "-9999px", width: 1, height: 1, overflow: "hidden" }}>
    <label>
      Факс
      <input type="text" name={HONEYPOT_NAME} tabIndex={-1} autoComplete="off" defaultValue="" />
    </label>
  </div>
);

export default HoneypotField;
