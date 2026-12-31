import { EditorSettingsForm } from '../writing/EditorSettingsForm';
import '../writing/writing.css';
import { Icon } from '../ui';

/** Settings card for the editor: themes, font, key bindings, spelling and focus mode (stored per account). */
export function EditorSettingsCard() {
  return (
    <section class="card editor-settings">
      <h2><Icon name="edit" /> Editor</h2>
      <p class="muted">These settings apply at once and follow your account to other browsers.</p>
      <EditorSettingsForm />
    </section>
  );
}
