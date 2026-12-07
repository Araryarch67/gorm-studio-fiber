package main

import (
	"log"
	"os"
	"time"

	gormstudio "github.com/Araryarch67/gorm-studio-fiber"
	"github.com/glebarez/sqlite"
	"github.com/gofiber/fiber/v2"
	"gorm.io/gorm"
)

type User struct {
	ID        uint           `gorm:"primaryKey"`
	Name      string         `gorm:"not null"`
	Email     string         `gorm:"uniqueIndex;not null"`
	Role      string         `gorm:"default:member"`
	Active    bool           `gorm:"default:true"`
	Age       *int
	CreatedAt time.Time
	UpdatedAt time.Time
	DeletedAt gorm.DeletedAt `gorm:"index"`
	Posts     []Post         `gorm:"foreignKey:AuthorID"`
}

type Post struct {
	ID        uint      `gorm:"primaryKey"`
	Title     string    `gorm:"not null"`
	Content   string
	Published bool      `gorm:"default:false"`
	Views     int       `gorm:"default:0"`
	AuthorID  uint      `gorm:"not null;index"`
	Author    User      `gorm:"foreignKey:AuthorID"`
	CreatedAt time.Time
	Comments  []Comment `gorm:"foreignKey:PostID"`
}

type Comment struct {
	ID        uint      `gorm:"primaryKey"`
	PostID    uint      `gorm:"not null;index"`
	Post      Post      `gorm:"foreignKey:PostID"`
	Author    string    `gorm:"not null"`
	Body      string    `gorm:"not null"`
	CreatedAt time.Time
}

func main() {
	// 1. Setup GORM seperti biasa (SQLite / PostgreSQL / MySQL)
	db, err := gorm.Open(sqlite.Open("file:studio_demo.db?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		log.Fatal(err)
	}

	if err := db.AutoMigrate(&User{}, &Post{}, &Comment{}); err != nil {
		log.Fatal(err)
	}

	seedDemoData(db)

	// 2. Setup Fiber seperti biasa
	app := fiber.New()

	app.Get("/", func(c *fiber.Ctx) error {
		return c.Redirect("/studio")
	})

	// 3. Cukup 1 baris untuk mount GORM Studio!
	//    Models bersifat opsional (otomatis mendeteksi semua tabel di DB),
	//    tapi menyertakan Models memberikan info relasi (FK link) & nama struct Go.
	gormstudio.MustMount(app, db, gormstudio.Config{
		Prefix: "/studio",
		Models: []any{&User{}, &Post{}, &Comment{}},
	})

	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	log.Printf("GORM Studio running at http://localhost:%s/studio", port)
	log.Fatal(app.Listen(":" + port))
}

func seedDemoData(db *gorm.DB) {
	age1, age2, age3 := 28, 34, 23
	users := []User{
		{Name: "Budi Santoso", Email: "budi@example.com", Role: "admin", Active: true, Age: &age1},
		{Name: "Siti Rahmawati", Email: "siti@example.com", Role: "editor", Active: true, Age: &age2},
		{Name: "Andi Pratama", Email: "andi@example.com", Role: "member", Active: false, Age: &age3},
		{Name: "Dewi Lestari", Email: "dewi@example.com", Role: "member", Active: true},
	}
	db.Create(&users)

	posts := []Post{
		{Title: "Getting Started with GoFiber + GORM", Content: "Fiber is fast and ergonomic...", Published: true, Views: 1420, AuthorID: users[0].ID},
		{Title: "Building a Prisma Studio Clone in Go", Content: "Embed HTML/CSS/JS directly into Go binary...", Published: true, Views: 980, AuthorID: users[0].ID},
		{Title: "PostgreSQL Indexing Tips", Content: "Use composite indexes wisely...", Published: false, Views: 120, AuthorID: users[1].ID},
		{Title: "Clean Architecture in Go", Content: "Keep handlers thin and domain pure...", Published: true, Views: 645, AuthorID: users[3].ID},
	}
	db.Create(&posts)

	comments := []Comment{
		{PostID: posts[0].ID, Author: "Siti", Body: "Super helpful guide!"},
		{PostID: posts[0].ID, Author: "Andi", Body: "Works great with Fiber v2."},
		{PostID: posts[1].ID, Author: "Dewi", Body: "Love the single-binary embedded UI!"},
	}
	db.Create(&comments)
}
