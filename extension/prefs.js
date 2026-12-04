import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function displayShortcut(accelerator) {
    return accelerator.replaceAll('<Control>', '<Ctrl>').replace(/<([^>]+)>/gu, '$1+')
        .replace(/\+([a-z])$/u, (_, letter) => `+${letter.toUpperCase()}`);
}

export default class CornerChatPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(480, 320);
        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup();
        page.add(group);
        window.add(page);

        const corner = new Adw.ComboRow({title: '浮窗位置',
            model: Gtk.StringList.new(['右下角', '左下角', '右上角', '左上角'])});
        settings.bind('corner', corner, 'selected', Gio.SettingsBindFlags.DEFAULT);
        const resetPosition = new Gtk.Button({label: '归位', valign: Gtk.Align.CENTER});
        resetPosition.connect('clicked', () => settings.reset('custom-position'));
        corner.add_suffix(resetPosition);
        group.add(corner);

        const shortcut = new Adw.EntryRow({title: '隐藏或打开角聊的快捷键',
            text: displayShortcut(settings.get_strv('toggle-chat')[0] ?? '')});
        const save = new Gtk.Button({label: '保存', valign: Gtk.Align.CENTER});
        shortcut.add_suffix(save);
        group.add(shortcut);
        const names = {ctrl: 'Control', control: 'Control', alt: 'Alt', super: 'Super', shift: 'Shift'};
        const commit = () => {
            const parts = shortcut.text.split('+').map(part => part.trim());
            const key = parts.pop();
            const modifiers = parts.map(part => names[part.toLowerCase()]);
            const input = modifiers.every(Boolean) ? `${modifiers.map(part => `<${part}>`).join('')}${key}` : '';
            const [valid, keyval, mask] = Gtk.accelerator_parse(input);
            const required = Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK | Gdk.ModifierType.SUPER_MASK;
            if (!valid || !(mask & required) || !Gtk.accelerator_valid(keyval, mask)) {
                shortcut.add_css_class('error');
                shortcut.title = '请输入组合键，例如 Ctrl+Alt+J';
                return;
            }
            const accelerator = Gtk.accelerator_name(Gdk.keyval_to_lower(keyval), mask);
            settings.set_strv('toggle-chat', [accelerator]);
            shortcut.text = displayShortcut(accelerator);
            shortcut.remove_css_class('error');
            shortcut.title = '隐藏或打开角聊的快捷键';
        };
        save.connect('clicked', commit);
        shortcut.connect('entry-activated', commit);
    }
}
