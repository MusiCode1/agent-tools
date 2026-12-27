/** What the decision model reads around the masked text. */
export const WORDS = { title: "כותרת", project: "פרויקט", messages: "הודעות" };
export const question = (work: string) =>
  `האם השיחה היא עבודה עבור מי שמעסיק את המשתמש? עבודה כזו כוללת: ${work}. כלים פרטיים של המשתמש ועניינים אישיים אינם עבודה כזו.`;
