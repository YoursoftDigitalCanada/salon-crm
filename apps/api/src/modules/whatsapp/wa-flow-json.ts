// The salon's booking Flow (PLAN.md review log #60), as Meta's Flow JSON 7.3 with our endpoint (data_api_version 3.0).
// Three screens; every list comes from the endpoint, so the Flow never goes stale when services, staff or hours change:
// - SERVICES: tick one or more services (CheckboxGroup, up to 20, titles 30);
// - WHEN: who (Dropdown, "Anyone available" when the salon allows it), the day (DatePicker, "YYYY-MM-DD" since 5.0,
//   between the salon's notice and how-far-ahead limits) and a free time (Dropdown, filled by the endpoint after the
//   day or the person is picked: on-select-action data_exchange);
// - CONFIRM: what, when and with whom; the name for a new client; an opt-in for WhatsApp updates; "Book" sends it all
//   to the endpoint, which books and closes the Flow (SUCCESS), or sends the client back to WHEN when the time is gone.
// Titles and labels are in the salon's language (a Flow's static texts are fixed when it's published); what the
// endpoint sends (services, names, times, the summary) is in the client's.
import { renderTemplate, type WaBotTexts } from "@salon/domain";

const OPTIONS = {
  type: "array",
  items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, description: { type: "string" } } },
};
const str = (example: string) => ({ type: "string", __example__: example });
const bool = (example: boolean) => ({ type: "boolean", __example__: example });
const ids = (example: string[]) => ({ type: "array", items: { type: "string" }, __example__: example });

export const FLOW_SCREENS = { services: "SERVICES", when: "WHEN", confirm: "CONFIRM" } as const;

export function bookingFlowJson(t: WaBotTexts["screens"], salon: string) {
  const s = FLOW_SCREENS;
  // Meta's limit is 120; the salon's name is cut so the sentence always fits.
  const optIn = renderTemplate(t.optIn, { salon: salon.slice(0, Math.max(10, 120 - t.optIn.replace("{{salon}}", "").length)) }).slice(0, 120);
  return {
    version: "7.3",
    data_api_version: "3.0",
    routing_model: { [s.services]: [s.when], [s.when]: [s.confirm], [s.confirm]: [] },
    screens: [
      {
        id: s.services,
        title: t.servicesTitle,
        data: { services: { ...OPTIONS, __example__: [{ id: "svc-1", title: "Haircut", description: "45 min · 30.00" }] } },
        layout: {
          type: "SingleColumnLayout",
          children: [
            { type: "CheckboxGroup", name: "services", label: t.servicesLabel, "data-source": "${data.services}", required: true, "min-selected-items": 1, "max-selected-items": 5 },
            { type: "Footer", label: t.next, "on-click-action": { name: "data_exchange", payload: { step: "services", services: "${form.services}" } } },
          ],
        },
      },
      {
        id: s.when,
        title: t.whenTitle,
        data: {
          service_ids: ids(["svc-1"]),
          staff: { ...OPTIONS, __example__: [{ id: "any", title: t.anyone }] },
          min_date: str("2026-01-05"),
          max_date: str("2026-03-05"),
          times: { ...OPTIONS, __example__: [{ id: "2026-01-05T15:00:00.000Z", title: "10:00" }] },
          has_times: bool(false),
          note: str(t.noTimes),
          show_note: bool(false),
        },
        layout: {
          type: "SingleColumnLayout",
          children: [
            {
              type: "Dropdown",
              name: "staff",
              label: t.staff,
              "data-source": "${data.staff}",
              required: true,
              "on-select-action": { name: "data_exchange", payload: { step: "times", service_ids: "${data.service_ids}", staff: "${form.staff}", date: "${form.date}" } },
            },
            {
              type: "DatePicker",
              name: "date",
              label: t.date,
              "min-date": "${data.min_date}",
              "max-date": "${data.max_date}",
              required: true,
              "on-select-action": { name: "data_exchange", payload: { step: "times", service_ids: "${data.service_ids}", staff: "${form.staff}", date: "${form.date}" } },
            },
            { type: "TextBody", text: "${data.note}", visible: "${data.show_note}" },
            { type: "Dropdown", name: "time", label: t.time, "data-source": "${data.times}", visible: "${data.has_times}", required: "${data.has_times}" },
            {
              type: "Footer",
              label: t.next,
              "on-click-action": { name: "data_exchange", payload: { step: "confirm", service_ids: "${data.service_ids}", staff: "${form.staff}", date: "${form.date}", time: "${form.time}" } },
            },
          ],
        },
      },
      {
        id: s.confirm,
        title: t.confirmTitle,
        terminal: true,
        data: {
          summary: str("Haircut\nMonday 5 January, 10:00\nWith Asha"),
          service_ids: ids(["svc-1"]),
          staff_id: str("any"),
          starts_at: str("2026-01-05T15:00:00.000Z"),
          ask_name: bool(true),
        },
        layout: {
          type: "SingleColumnLayout",
          children: [
            { type: "TextBody", text: "${data.summary}" },
            { type: "TextInput", name: "name", label: t.name, "input-type": "text", visible: "${data.ask_name}", required: "${data.ask_name}", "max-chars": "60" },
            { type: "OptIn", name: "opt_in", label: optIn },
            {
              type: "Footer",
              label: t.book,
              "on-click-action": {
                name: "data_exchange",
                payload: { step: "book", service_ids: "${data.service_ids}", staff: "${data.staff_id}", starts_at: "${data.starts_at}", name: "${form.name}", opt_in: "${form.opt_in}" },
              },
            },
          ],
        },
      },
    ],
  };
}
